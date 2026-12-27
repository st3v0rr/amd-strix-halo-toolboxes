"""Predicted denoising steps: which are computed, and that the rest are the
straight line through the last two computed ones."""

from __future__ import annotations

import copy
from types import SimpleNamespace

import pytest

from media_api.errors import ConfigError
from media_api.registry import _default_model_data, load_registry


@pytest.mark.parametrize(
    ("change", "profile"),
    [
        ({"predict_every": 1}, "bf16"),
        ({"predict_every": -2}, "bf16"),
        ({"predict_every": True}, "bf16"),
        ({"predict_every": "3"}, "bf16"),
        ({"predict_every": 3}, "turbo-8step"),
    ],
)
def test_predict_every_is_checked(change, profile):
    data = copy.deepcopy(_default_model_data())
    model = next(m for m in data if m["id"] == "qwen-image-2.1")
    next(p for p in model["profiles"] if p["id"] == profile).update(change)
    with pytest.raises(ConfigError, match="predict_every"):
        load_registry(data, include_defaults=False)


def test_eighteen_of_forty_steps_are_computed_and_short_runs_completely():
    pytest.importorskip("torch")
    from media_api.providers.step_prediction import is_computed

    assert sum(is_computed(i, 40, 3) for i in range(40)) == 18
    assert all(is_computed(i, 6, 3) for i in range(6))


def test_predicted_steps_extrapolate_per_guidance_branch():
    torch = pytest.importorskip("torch")
    from media_api.providers.step_prediction import StepPredictor

    calls = []

    def forward(**kwargs):
        # Linear in time, a different line per branch, with two prefix tokens in front.
        calls.append(kwargs["timestep"].item())
        value = kwargs["slope"] * kwargs["timestep"].item() + 1
        return (torch.cat([torch.full((1, 2, 3), 99.0), torch.full((1, 4, 3), value)], dim=1),)

    model = SimpleNamespace(forward=forward)
    predictor = StepPredictor(model, 3)
    predictor.steps = 12
    for _ in range(2):  # a second image starts afresh
        calls.clear()
        branches = [(SimpleNamespace(), 2.0), (SimpleNamespace(), -5.0)]
        for step in range(12):
            time = 1 - step / 12
            for cache, slope in branches:
                (out,) = model.forward(
                    timestep=torch.tensor([time]),
                    img_shapes=[[(1, 2, 2)]],
                    kv_cache=cache,
                    kv_cache_mode="cached" if step else "extract",
                    slope=slope,
                )
                assert out.shape == (1, 4, 3)
                assert torch.allclose(out, torch.full_like(out, slope * time + 1), atol=1e-5)
        assert len(calls) == 2 * 8  # steps 0-3, 4, 7, 10, 11
