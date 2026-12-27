"""A faster transformer path for Qwen-Image-2.1 on gfx1151, in Triton.

At 2048 x 2048 the transformer attends over 16k tokens, and more than half of
every step went into PyTorch's scaled_dot_product_attention: AOTriton's flash
kernel reaches about 10 TFLOPS there, while a plain BF16 matmul on the same GPU
reaches 37. Three kernels, compiled by the Triton that AMD's torch wheel brings
along, replace what surrounds the matmuls:

- `flash`: flash attention with block sizes measured on gfx1151, one workgroup
  per 128 queries. About 2.9 times as fast as AOTriton at 4k and 16k tokens.
- `norm_rope_pack`: RMSNorm, rotary embedding and the change from (tokens,
  heads, dim) to (heads, tokens, dim) in one pass. Each head lying in one piece
  is what lets `flash` run at full speed.
- `pack` and `unpack`: that change of layout alone, for the values and back
  again for the result. PyTorch's strided copy takes eight times as long.

`block_forward` does the arithmetic of diffusers' block with fewer temporary
tensors: once the prompt sits in the KV cache every remaining token belongs to
the target image, so its modulation stays one row instead of one per token.

The weights, the BF16 matmuls and the sampling are untouched; results differ
from diffusers' path by BF16 rounding. `enable` runs the kernels against
PyTorch first and leaves the model on diffusers' path if they are unavailable
or disagree.
"""

from __future__ import annotations

import logging
import types
from typing import Any

import torch
import torch.nn.functional as F
from torch import nn

log = logging.getLogger("media_api.strix_attention")

# Measured on gfx1151 at 16384 queries (ms per call, 32 heads of 128): 128/32/8
# 143, 64/64/4 150, 128/128/8 167, 128/16/8 176; AOTriton 414. More than one
# pipeline stage was up to ten times slower.
QUERY_BLOCK, KEY_BLOCK, FLASH_WARPS = 128, 32, 8
PACK_BLOCK, PACK_WARPS = 4, 8
LOG2_E = 1.4426950408889634


class TorchKernels:
    """What the Triton kernels compute, in plain PyTorch: the reference for the
    self-test, and what the tests run on a CPU."""

    @staticmethod
    def norm_rope_pack(x, weight, eps, freqs, out) -> None:
        wide = x.float()
        wide = wide * torch.rsqrt(wide.pow(2).mean(-1, keepdim=True) + eps) * weight.float()
        rotated = torch.view_as_complex(wide.unflatten(-1, (-1, 2))) * freqs[None, :, None]
        out.copy_(torch.view_as_real(rotated).flatten(-2).transpose(1, 2))

    @staticmethod
    def pack(x, out) -> None:
        out.copy_(x.transpose(1, 2))

    @staticmethod
    def unpack(x, out) -> None:
        out.copy_(x.transpose(1, 2))

    @staticmethod
    def flash(q, k, v, out) -> None:
        out.copy_(F.scaled_dot_product_attention(q, k, v))


def triton_kernels() -> Any:
    """Build the Triton kernels; imports triton, so only where it is needed."""
    import triton
    import triton.language as tl

    @triton.jit
    def norm_rope_pack_kernel(
        x_ptr, w_ptr, f_ptr, o_ptr, length, o_head, eps,
        HEADS: tl.constexpr, HALF: tl.constexpr, BLOCK: tl.constexpr,
    ):  # fmt: skip
        tokens = tl.program_id(0) * BLOCK + tl.arange(0, BLOCK)
        ok = tokens[:, None] < length
        pair = 2 * tl.arange(0, HALF)[None, :]
        at = tokens[:, None] * (2 * HALF) + pair
        cos = tl.load(f_ptr + at, mask=ok, other=0.0)
        sin = tl.load(f_ptr + at + 1, mask=ok, other=0.0)
        w_re = tl.load(w_ptr + pair).to(tl.float32)
        w_im = tl.load(w_ptr + pair + 1).to(tl.float32)
        for head in range(HEADS):
            source = x_ptr + (tokens[:, None] * HEADS + head) * (2 * HALF) + pair
            re = tl.load(source, mask=ok, other=0.0).to(tl.float32)
            im = tl.load(source + 1, mask=ok, other=0.0).to(tl.float32)
            inverse = tl.math.rsqrt(tl.sum(re * re + im * im, 1) / (2 * HALF) + eps)[:, None]
            re = re * inverse * w_re
            im = im * inverse * w_im
            target = o_ptr + head * o_head + at
            tl.store(target, (re * cos - im * sin).to(o_ptr.dtype.element_ty), mask=ok)
            tl.store(target + 1, (re * sin + im * cos).to(o_ptr.dtype.element_ty), mask=ok)

    @triton.jit
    def pack_kernel(
        x_ptr, o_ptr, length, o_head,
        HEADS: tl.constexpr, DIM: tl.constexpr, BLOCK: tl.constexpr,
    ):  # fmt: skip
        tokens = tl.program_id(0) * BLOCK + tl.arange(0, BLOCK)
        ok = tokens[:, None] < length
        dim = tl.arange(0, DIM)[None, :]
        for head in range(HEADS):
            x = tl.load(x_ptr + (tokens[:, None] * HEADS + head) * DIM + dim, mask=ok, other=0.0)
            tl.store(o_ptr + head * o_head + tokens[:, None] * DIM + dim, x, mask=ok)

    @triton.jit
    def unpack_kernel(
        x_ptr, o_ptr, length, x_head,
        HEADS: tl.constexpr, DIM: tl.constexpr, BLOCK: tl.constexpr,
    ):  # fmt: skip
        tokens = tl.program_id(0) * BLOCK + tl.arange(0, BLOCK)
        ok = tokens[:, None] < length
        dim = tl.arange(0, DIM)[None, :]
        for head in range(HEADS):
            x = tl.load(x_ptr + head * x_head + tokens[:, None] * DIM + dim, mask=ok, other=0.0)
            tl.store(o_ptr + (tokens[:, None] * HEADS + head) * DIM + dim, x, mask=ok)

    @triton.jit
    def flash_kernel(
        q_ptr, k_ptr, v_ptr, o_ptr, q_len, k_len, q_head, k_head, v_head, o_head, scale,
        DIM: tl.constexpr, BLOCK_Q: tl.constexpr, BLOCK_K: tl.constexpr,
    ):  # fmt: skip
        # Softmax over all keys with a running maximum, one block of keys at a time.
        head = tl.program_id(1)
        q_at = tl.program_id(0) * BLOCK_Q + tl.arange(0, BLOCK_Q)
        q_ok = q_at[:, None] < q_len
        dim = tl.arange(0, DIM)[None, :]
        q = tl.load(q_ptr + head * q_head + q_at[:, None] * DIM + dim, mask=q_ok, other=0.0)
        k_ptr += head * k_head
        v_ptr += head * v_head
        top = tl.full([BLOCK_Q], float("-inf"), tl.float32)
        total = tl.zeros([BLOCK_Q], tl.float32)
        mixed = tl.zeros([BLOCK_Q, DIM], tl.float32)
        for start in range(0, k_len, BLOCK_K):
            k_at = start + tl.arange(0, BLOCK_K)
            k_ok = k_at < k_len
            where = k_at[:, None] * DIM + dim
            k = tl.load(k_ptr + where, mask=k_ok[:, None], other=0.0)
            scores = tl.dot(q, tl.trans(k)) * scale
            scores = tl.where(k_ok[None, :], scores, float("-inf"))
            new_top = tl.maximum(top, tl.max(scores, 1))
            weights = tl.math.exp2(scores - new_top[:, None])
            shrink = tl.math.exp2(top - new_top)
            total = total * shrink + tl.sum(weights, 1)
            v = tl.load(v_ptr + where, mask=k_ok[:, None], other=0.0)
            mixed = tl.dot(weights.to(v.dtype), v, mixed * shrink[:, None])
            top = new_top
        mixed = mixed / total[:, None]
        target = o_ptr + head * o_head + q_at[:, None] * DIM + dim
        tl.store(target, mixed.to(o_ptr.dtype.element_ty), mask=q_ok)

    class TritonKernels:
        @staticmethod
        def norm_rope_pack(x, weight, eps, freqs, out) -> None:
            _, length, heads, dim = x.shape
            norm_rope_pack_kernel[(triton.cdiv(length, PACK_BLOCK),)](
                x, weight, torch.view_as_real(freqs), out, length, out.stride(1), eps,
                HEADS=heads, HALF=dim // 2, BLOCK=PACK_BLOCK, num_warps=PACK_WARPS,
            )  # fmt: skip

        @staticmethod
        def pack(x, out) -> None:
            _, length, heads, dim = x.shape
            pack_kernel[(triton.cdiv(length, PACK_BLOCK),)](
                x, out, length, out.stride(1), HEADS=heads, DIM=dim, BLOCK=PACK_BLOCK, num_warps=PACK_WARPS
            )

        @staticmethod
        def unpack(x, out) -> None:
            _, heads, length, dim = x.shape
            unpack_kernel[(triton.cdiv(length, PACK_BLOCK),)](
                x, out, length, x.stride(1), HEADS=heads, DIM=dim, BLOCK=PACK_BLOCK, num_warps=PACK_WARPS
            )

        @staticmethod
        def flash(q, k, v, out) -> None:
            _, heads, q_len, dim = q.shape
            flash_kernel[(triton.cdiv(q_len, QUERY_BLOCK), heads)](
                q, k, v, out, q_len, k.shape[2],
                q.stride(1), k.stride(1), v.stride(1), out.stride(1), dim**-0.5 * LOG2_E,
                DIM=dim, BLOCK_Q=QUERY_BLOCK, BLOCK_K=KEY_BLOCK, num_warps=FLASH_WARPS, num_stages=1,
            )  # fmt: skip

    return TritonKernels


class PackedAttnProcessor:
    """diffusers' QwenImage21AttnProcessor on the kernels above.

    Keys and values are (1, heads, tokens, dim) here, in the KV cache too: the
    cache is created per image and only this processor reads it.
    """

    _attention_backend = None
    _parallel_config = None

    def __init__(self, kernels: Any) -> None:
        self.kernels = kernels

    def __call__(
        self,
        attn,
        hidden_states,
        attention_mask=None,
        rotary_emb=None,
        layer_cache=None,
        kv_cache_mode=None,
        cache_write_slice=None,
        segments=None,
        key_valid=None,
    ):
        batch, length, _ = hidden_states.shape
        if batch != 1 or attention_mask is not None or key_valid is not None:
            # One prompt per call has no padding; the API never sends more.
            raise ValueError("the packed attention path takes one unpadded prompt")
        heads, dim = attn.heads, attn.inner_dim // attn.heads
        cached = layer_cache.get() if kv_cache_mode == "cached" else None
        prefix = cached[0].shape[2] if cached else 0

        q = hidden_states.new_empty(1, heads, length, dim)
        k = hidden_states.new_empty(1, heads, prefix + length, dim)
        v = torch.empty_like(k)

        def split(projection):
            return projection(hidden_states).view(1, length, heads, dim)

        self.kernels.norm_rope_pack(split(attn.to_q), attn.norm_q.weight, attn.norm_q.eps, rotary_emb, q)
        self.kernels.norm_rope_pack(
            split(attn.to_k), attn.norm_k.weight, attn.norm_k.eps, rotary_emb, k[:, :, prefix:]
        )
        self.kernels.pack(split(attn.to_v), v[:, :, prefix:])
        out = torch.empty_like(q)

        if cached:
            k[:, :, :prefix], v[:, :, :prefix] = cached
            self.kernels.flash(q, k, v, out)
        else:
            if kv_cache_mode == "extract" and cache_write_slice is not None:
                layer_cache.store(k[:, :, cache_write_slice].clone(), v[:, :, cache_write_slice].clone())
            # The prefix is causal between its text and image blocks: each one
            # sees what precedes it plus itself, text only up to its own token.
            done = 0
            for start, end, is_text in segments or ():
                if is_text:
                    mask = torch.ones(end - start, end, dtype=torch.bool, device=q.device).tril(start)
                    out[:, :, start:end] = F.scaled_dot_product_attention(
                        q[:, :, start:end], k[:, :, :end], v[:, :, :end], attn_mask=mask
                    )
                else:
                    self.kernels.flash(q[:, :, start:end], k[:, :, :end], v[:, :, :end], out[:, :, start:end])
                done = end
            self.kernels.flash(q[:, :, done:], k, v, out[:, :, done:])
        mixed = hidden_states.new_empty(1, length, heads, dim)
        self.kernels.unpack(out, mixed)
        return attn.to_out[1](attn.to_out[0](mixed.flatten(2)))


def block_forward(
    self, hidden_states, modulation, target_token_mask=None, kv_cache_mode=None, **attention_kwargs
):
    """QwenImage21TransformerBlock.forward, for inference only (writes in place)."""
    if kv_cache_mode == "cached" and target_token_mask is not None:
        # Only target tokens are left, so the t = 0 row in the last place is not read.
        modulation, target_token_mask = modulation[:-1], None

    def rows(params):
        if target_token_mask is None:
            return params.unsqueeze(1)
        return torch.where(
            target_token_mask.view(1, -1, 1), params[:-1].unsqueeze(1), params[-1:].unsqueeze(0)
        )

    scale1, gate1, scale2, gate2 = modulation.chunk(4, dim=-1)
    x = self.img_norm1(hidden_states).mul_(1 + rows(scale1))
    x = self.attn(hidden_states=x, kv_cache_mode=kv_cache_mode, **attention_kwargs)
    hidden_states = torch.addcmul(hidden_states, rows(gate1).tanh(), x)
    del x
    x = self.img_norm2(hidden_states).mul_(1 + rows(scale2))
    mlp = self.img_mlp
    x = mlp.out(F.silu(mlp.gate_layer(x), inplace=True).mul_(mlp.proj(x)))
    return hidden_states.addcmul_(rows(gate2).tanh(), x)


def install(transformer: nn.Module, kernels: Any) -> None:
    processor = PackedAttnProcessor(kernels)
    for block in transformer.transformer_blocks:
        block.attn.processor = processor
        block.forward = types.MethodType(block_forward, block)


def self_test(kernels: Any, device: torch.device, heads: int, dim: int) -> None:
    """Compile the kernels and compare them with PyTorch; raises if they disagree.

    The lengths are no multiple of any block size, so the masked tails count too.
    """
    generator = torch.Generator(device).manual_seed(0)

    def noise(*shape):
        return torch.randn(*shape, device=device, generator=generator)

    q_len, k_len = 300, 331
    weight = noise(dim).abs().add(0.5).bfloat16()
    freqs = torch.polar(torch.ones(k_len, dim // 2, device=device), noise(k_len, dim // 2) * 3)
    x, values = noise(1, k_len, heads, dim).bfloat16(), noise(1, k_len, heads, dim).bfloat16()

    def run(impl):
        k = x.new_empty(1, heads, k_len, dim)
        v = torch.empty_like(k)
        out = x.new_empty(1, heads, q_len, dim)
        unpacked = x.new_empty(1, q_len, heads, dim)
        impl.norm_rope_pack(x, weight, 1e-6, freqs, k)
        impl.pack(values, v)
        impl.flash(k[:, :, :q_len], k, v, out)
        impl.unpack(out, unpacked)
        return {"norm_rope_pack": k, "pack": v, "flash": out, "unpack": unpacked}

    want, got = run(TorchKernels), run(kernels)
    for name, expected in want.items():
        error = (got[name].float() - expected.float()).norm() / expected.float().norm()
        if not error < 0.01:  # also catches NaN
            raise RuntimeError(f"{name} is off by {float(error):.3g}")


def enable(transformer: nn.Module, device: torch.device) -> bool:
    """Move a loaded QwenImage21Transformer2DModel to the fast path if this GPU can run it."""
    if device.type != "cuda" or not torch.version.hip:
        return False
    arch = str(getattr(torch.cuda.get_device_properties(device), "gcnArchName", "")).split(":")[0]
    if arch != "gfx1151":
        log.info("fast attention is tuned for gfx1151, not %s; using PyTorch's", arch or "this GPU")
        return False
    config: Any = transformer.config
    try:
        kernels = triton_kernels()
        with torch.inference_mode():
            self_test(kernels, device, config.num_attention_heads, config.attention_head_dim)
    except Exception as exc:
        log.warning("fast attention is not available, using PyTorch's: %s", exc)
        return False
    install(transformer, kernels)
    log.info("fast attention enabled")
    return True
