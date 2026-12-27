"""The packed attention path of Qwen-Image-2.1 against diffusers' own, on the CPU.

The Triton kernels need the GPU; here their PyTorch twins (TorchKernels) run,
which checks everything around them: segments, KV cache, modulation. On the
box, `enable` compares kernels and twins at every model load.
"""

from __future__ import annotations

import copy

import pytest

torch = pytest.importorskip("torch")
pytest.importorskip("diffusers")

from diffusers import QwenImage21Transformer2DModel  # noqa: E402
from diffusers.models.transformers.transformer_qwenimage21 import QwenImage21KVCache  # noqa: E402

from media_api.providers import strix_attention  # noqa: E402
from media_api.providers.strix_attention import TorchKernels, enable, install, self_test  # noqa: E402


@pytest.fixture
def models():
    torch.manual_seed(0)
    stock = QwenImage21Transformer2DModel(
        attention_head_dim=8,
        axes_dims_rope=[2, 2, 4],
        context_in_dim=16,
        in_channels=8,
        out_channels=8,
        num_attention_heads=2,
        num_layers=2,
    ).eval()
    fast = copy.deepcopy(stock)
    install(fast, TorchKernels)
    return stock, fast


def inputs(edit: bool):
    """Seven text tokens and a 4x6 target; an edit has a 4x4 input image after the third."""
    torch.manual_seed(1)
    slots = [False] * 3 + [True] * (4 if edit else 0) + [False] * 4
    condition = 16 if edit else 0
    return dict(
        hidden_states=torch.randn(1, condition + 24, 8),
        encoder_hidden_states=torch.randn(1, len(slots), 16),
        img_shapes=[[(1, 4, 4)] * edit + [(1, 4, 6)]],
        img_mask=torch.tensor([slots + [True] * 6]),
        return_dict=False,
    )


@pytest.mark.parametrize("edit", [False, True])
def test_matches_diffusers_with_and_without_the_kv_cache(models, edit):
    args = inputs(edit)
    with torch.inference_mode():
        plain = [m(timestep=torch.tensor([0.9]), **args)[0] for m in models]
        assert torch.allclose(*plain, atol=1e-5)
        caches = [QwenImage21KVCache(2) for _ in models]
        for step, mode in ((0.9, "extract"), (0.6, "cached"), (0.2, "cached")):
            a, b = (
                m(timestep=torch.tensor([step]), kv_cache=c, kv_cache_mode=mode, **args)[0][:, -24:]
                for m, c in zip(models, caches, strict=True)
            )
            assert torch.allclose(a, b, atol=1e-5), mode


def test_padded_or_batched_prompts_are_refused(models):
    args = inputs(edit=False)
    mask = torch.tensor([[True] * 6 + [False]])
    with torch.inference_mode(), pytest.raises(ValueError, match="one unpadded prompt"):
        models[1](timestep=torch.tensor([0.5]), encoder_hidden_states_mask=mask, **args)


def test_other_devices_keep_diffusers_path(models):
    stock, _ = models
    before = stock.transformer_blocks[0].attn.processor
    assert enable(stock, torch.device("cpu")) is False
    assert stock.transformer_blocks[0].attn.processor is before
    assert "forward" not in vars(stock.transformer_blocks[0])


def test_self_test_accepts_the_reference_and_rejects_a_wrong_kernel():
    self_test(TorchKernels, torch.device("cpu"), heads=2, dim=8)

    class Wrong(TorchKernels):
        @staticmethod
        def flash(q, k, v, out):
            out.fill_(float("nan"))

    with pytest.raises(RuntimeError, match="flash is off"):
        self_test(Wrong, torch.device("cpu"), heads=2, dim=8)


def test_a_failing_kernel_build_leaves_the_model_alone(models, monkeypatch):
    stock, _ = models

    class Properties:
        gcnArchName = "gfx1151:sramecc-"

    monkeypatch.setattr(torch.version, "hip", "7.15", raising=False)
    monkeypatch.setattr(torch.cuda, "get_device_properties", lambda device: Properties())

    def broken():
        raise ImportError("no triton")

    monkeypatch.setattr(strix_attention, "triton_kernels", broken)
    assert enable(stock, torch.device("cuda")) is False
    assert "forward" not in vars(stock.transformer_blocks[0])
