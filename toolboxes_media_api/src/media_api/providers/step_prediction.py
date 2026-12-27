"""Predict some denoising steps of Qwen-Image-2.1 instead of computing them.

Over a 40-step schedule the transformer's output changes slowly and nearly
linearly, so between two real evaluations it can be extrapolated from the last
two (first-order, as TaylorSeer does with features). Every sampler step still
runs; only the transformer calls get fewer. The first steps set the
composition and the last ones the detail, so those are always computed.

Measured with 40 steps at 1024 x 1024 on three prompts: every third step
computed (18 evaluations) keeps composition, text and texture with small
differences in detail; every fourth begins to lose small text, and a
second-order extrapolation was worse than the first-order one throughout.
"""

from __future__ import annotations

import math
from typing import Any

import torch
from torch import nn

WARMUP_STEPS = 4
FINAL_STEPS = 2


def is_computed(step: int, steps: int, every: int) -> bool:
    return step < WARMUP_STEPS or step >= steps - FINAL_STEPS or (step - WARMUP_STEPS) % every == 0


class StepPredictor:
    """Wraps a QwenImage21Transformer2DModel's forward.

    The history lives on the pipeline's KV cache object: there is one per image
    and per guidance branch, so branches cannot mix and nothing outlives a job.
    """

    def __init__(self, transformer: nn.Module, every: int) -> None:
        self.every = every
        self.steps = 0  # set before each generation
        self._forward = transformer.forward
        transformer.forward = self

    def __call__(self, *args: Any, **kwargs: Any) -> tuple[torch.Tensor]:
        cache = kwargs["kv_cache"]
        if kwargs["kv_cache_mode"] == "extract":
            cache.step, cache.history = 0, []
        step, history = cache.step, cache.history
        cache.step += 1
        time = float(kwargs["timestep"][0])
        if is_computed(step, self.steps, self.every):
            target = math.prod(kwargs["img_shapes"][0][-1])
            output = self._forward(*args, **kwargs)[0][:, -target:]
            cache.history = [*history[-1:], (time, output)]
            return (output,)
        (t0, first), (t1, second) = history
        return (torch.lerp(first.float(), second.float(), (time - t0) / (t1 - t0)).to(second.dtype),)
