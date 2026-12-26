"""M1-M9 Supervised ML Models + Deterministic Evaluators for AI Video Intelligence Engine."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import joblib
import numpy as np
import torch
import torch.nn as nn
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.multiclass import OneVsRestClassifier
from sklearn.pipeline import FeatureUnion
from sklearn.preprocessing import MultiLabelBinarizer

try:
    from lightgbm import LGBMRegressor as _LGBMRegressor  # type: ignore
except Exception:
    _LGBMRegressor = None

from datasets.schema import EmotionLabel, VisualCategory
from feature_extraction.hardware import detect_hardware

VISUAL_CATEGORIES = [c.value for c in VisualCategory]
EMOTION_LABELS = [e.value for e in EmotionLabel]


def _safe_gbdt_regressor() -> Any:
    """Uses LightGBM when libomp is available, or scikit-learn LightGBM-style HistGradientBoostingRegressor cleanly."""
    if _LGBMRegressor is not None:
        return _LGBMRegressor(
            n_estimators=90,
            learning_rate=0.07,
            num_leaves=15,
            min_child_samples=4,
            subsample_for_bin=500,
            random_state=42,
            verbose=-1,
            n_jobs=1,
        )
    return HistGradientBoostingRegressor(
        max_iter=90,
        learning_rate=0.07,
        max_leaf_nodes=15,
        min_samples_leaf=4,
        random_state=42,
    )


class ScriptVisualRelevanceModel:
    """M1: Predicts relevance_score (0-100), subject_match, action_match, semantic_confidence."""

    def __init__(self) -> None:
        self.model: Any = None
        self.trained = False

    def fit(self, X: np.ndarray, y: np.ndarray) -> None:
        self.model = _safe_gbdt_regressor()
        self.model.fit(X, y)
        self.trained = True

    def predict(self, x_row: np.ndarray) -> dict[str, float]:
        if self.model is not None and self.trained:
            pred = float(np.clip(self.model.predict(x_row.reshape(1, -1))[0], 0.0, 100.0))
            conf = float(min(0.96, 0.55 + abs(pred - 50.0) / 120.0))
        else:
            # Features are normalized 0..1, so scale cleanly to 0..100
            clip_n = float(x_row[0]) if len(x_row) > 0 else 0.5
            qwen_n = float(x_row[1]) if len(x_row) > 1 else clip_n
            subj_n = float(x_row[2]) if len(x_row) > 2 else 0.5
            pred = float(np.clip((0.45 * clip_n + 0.35 * qwen_n + 0.20 * subj_n) * 100.0, 0.0, 100.0))
            conf = 0.55
        return {
            "relevance_score": round(pred, 2),
            "subject_match": round(float(np.clip(x_row[2] * 100.0 if len(x_row) > 2 else pred, 0.0, 100.0)), 2),
            "action_match": round(float(np.clip(x_row[3] * 100.0 if len(x_row) > 3 else pred * 0.92, 0.0, 100.0)), 2),
            "semantic_confidence": round(conf, 3),
        }

    def save(self, directory: Path) -> None:
        joblib.dump({"model": self.model, "trained": self.trained}, directory / "m1_relevance.joblib")

    @classmethod
    def load(cls, directory: Path) -> "ScriptVisualRelevanceModel":
        inst = cls()
        p = directory / "m1_relevance.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.model = data["model"]
            inst.trained = bool(data.get("trained", False))
        return inst


class ImageAestheticRanker:
    """M2: Predicts human aesthetic quality score (0-100)."""

    def __init__(self) -> None:
        self.model: Any = None
        self.trained = False

    def fit(self, X: np.ndarray, y: np.ndarray) -> None:
        self.model = _safe_gbdt_regressor()
        self.model.fit(X, y)
        self.trained = True

    def predict(self, x_row: np.ndarray) -> dict[str, float]:
        if self.model is not None and self.trained:
            pred = float(np.clip(self.model.predict(x_row.reshape(1, -1))[0], 0.0, 100.0))
            conf = 0.84
        else:
            pred = float(np.clip(float(x_row[0]) * 100.0, 0.0, 100.0))
            conf = 0.5
        return {"aesthetic_score": round(pred, 2), "confidence": conf}

    def save(self, directory: Path) -> None:
        joblib.dump({"model": self.model, "trained": self.trained}, directory / "m2_aesthetic.joblib")

    @classmethod
    def load(cls, directory: Path) -> "ImageAestheticRanker":
        inst = cls()
        p = directory / "m2_aesthetic.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.model = data["model"]
            inst.trained = bool(data.get("trained", False))
        return inst


class CompositionSaliencyRanker:
    """M3: Predicts 9:16 composition, subject visibility, and focal-safe-zone alignment."""

    def __init__(self) -> None:
        self.model: Any = None
        self.trained = False

    def fit(self, X: np.ndarray, y: np.ndarray) -> None:
        self.model = _safe_gbdt_regressor()
        self.model.fit(X, y)
        self.trained = True

    def predict(self, x_row: np.ndarray) -> dict[str, float]:
        if self.model is not None and self.trained:
            pred = float(np.clip(self.model.predict(x_row.reshape(1, -1))[0], 0.0, 100.0))
        else:
            pred = float(np.clip((float(x_row[0]) * 0.55 + float(x_row[1]) * 0.45) * 100.0, 0.0, 100.0))
        safe_ratio = float(x_row[1]) if len(x_row) > 1 else 0.7
        return {
            "composition_score": round(pred, 2),
            "subject_visibility": round(min(100.0, pred * 0.95), 2),
            "safe_area_compatibility": round(min(100.0, safe_ratio * 100.0), 2),
        }

    def save(self, directory: Path) -> None:
        joblib.dump({"model": self.model, "trained": self.trained}, directory / "m3_composition.joblib")

    @classmethod
    def load(cls, directory: Path) -> "CompositionSaliencyRanker":
        inst = cls()
        p = directory / "m3_composition.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.model = data["model"]
            inst.trained = bool(data.get("trained", False))
        return inst


class SceneTypeClassifier:
    """M4: Multilabel Scene Type Classifier + blueprint baseline decision rule."""

    def __init__(self) -> None:
        self.vectorizer = FeatureUnion(
            [
                ("word", TfidfVectorizer(ngram_range=(1, 2), max_features=2000, sublinear_tf=True)),
                ("char", TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), max_features=2500, sublinear_tf=True)),
            ]
        )
        self.mlb = MultiLabelBinarizer(classes=VISUAL_CATEGORIES)
        self.clf = OneVsRestClassifier(LogisticRegression(max_iter=800, C=4.0, class_weight="balanced"))
        self.trained = False

    def fit(self, texts: list[str], label_lists: list[list[str]]) -> None:
        X = self.vectorizer.fit_transform(texts)
        Y = self.mlb.fit_transform(label_lists)
        self.clf.fit(X, Y)
        self.trained = True

    @staticmethod
    def choose_visual_type_baseline(flags: dict[str, bool]) -> str:
        """Exact blueprint baseline decision function from Section 5."""
        if flags.get("is_real_world_event"):
            return VisualCategory.DOCUMENTARY.value
        if flags.get("is_visual_experiment"):
            return VisualCategory.OPTICAL_ILLUSION.value
        if flags.get("contains_statistics"):
            return VisualCategory.INFOGRAPHIC.value
        if flags.get("explains_scientific_mechanism"):
            return VisualCategory.SCIENTIFIC_VIS.value
        if flags.get("describes_abstract_concept"):
            return VisualCategory.METAPHORICAL_ANIMATION.value
        if flags.get("contains_software_steps"):
            return VisualCategory.UI_DEMO.value
        return VisualCategory.PHOTOREALISTIC.value

    def predict(self, text: str, structural_flags: dict[str, bool] | None = None) -> dict[str, Any]:
        flags = structural_flags or {}
        baseline = self.choose_visual_type_baseline(flags)
        if not self.trained:
            return {
                "primary_category": baseline,
                "candidate_categories": [baseline],
                "probabilities": {baseline: 0.72},
                "confidence": 0.6,
            }

        X = self.vectorizer.transform([text])
        probs = self.clf.predict_proba(X)[0]
        prob_map = {cls_name: round(float(p), 4) for cls_name, p in zip(self.mlb.classes_, probs)}
        ranked = sorted(prob_map.items(), key=lambda kv: kv[1], reverse=True)
        top_cat, top_prob = ranked[0]
        candidates = [c for c, p in ranked if p >= 0.28][:3]
        if top_prob < 0.35 and baseline != VisualCategory.PHOTOREALISTIC.value:
            # Blend baseline rule cleanly when classifier probability is uncertain
            candidates = [baseline] + [c for c in candidates if c != baseline]
            top_cat = baseline
        if not candidates:
            candidates = [top_cat]
        return {
            "primary_category": top_cat,
            "candidate_categories": candidates,
            "probabilities": dict(ranked[:5]),
            "confidence": round(min(0.97, max(0.45, top_prob)), 3),
        }

    def save(self, directory: Path) -> None:
        joblib.dump(
            {"vectorizer": self.vectorizer, "mlb": self.mlb, "clf": self.clf, "trained": self.trained},
            directory / "m4_scene_type.joblib",
        )

    @classmethod
    def load(cls, directory: Path) -> "SceneTypeClassifier":
        inst = cls()
        p = directory / "m4_scene_type.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.vectorizer = data["vectorizer"]
            inst.mlb = data["mlb"]
            inst.clf = data["clf"]
            inst.trained = bool(data.get("trained", False))
        return inst


class EmotionClassifier:
    """M5: 10-class Emotion Classifier over sentence + narrative context."""

    def __init__(self) -> None:
        self.vectorizer = FeatureUnion(
            [
                ("word", TfidfVectorizer(ngram_range=(1, 2), max_features=1800, sublinear_tf=True)),
                ("char", TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), max_features=2200, sublinear_tf=True)),
            ]
        )
        self.clf = LogisticRegression(max_iter=800, C=3.5, class_weight="balanced")
        self.classes_: list[str] = list(EMOTION_LABELS)
        self.trained = False

    def fit(self, texts: list[str], labels: list[str]) -> None:
        X = self.vectorizer.fit_transform(texts)
        self.clf.fit(X, labels)
        self.classes_ = [str(c) for c in self.clf.classes_]
        self.trained = True

    def predict(self, text: str) -> dict[str, Any]:
        if not self.trained:
            return {"emotion": EmotionLabel.CURIOSITY.value, "confidence": 0.5, "probabilities": {"curiosity": 0.5}}
        X = self.vectorizer.transform([text])
        probs = self.clf.predict_proba(X)[0]
        ranked = sorted(zip(self.classes_, probs), key=lambda kv: kv[1], reverse=True)
        return {
            "emotion": ranked[0][0],
            "confidence": round(float(ranked[0][1]), 3),
            "probabilities": {k: round(float(v), 4) for k, v in ranked[:4]},
        }

    def save(self, directory: Path) -> None:
        joblib.dump(
            {"vectorizer": self.vectorizer, "clf": self.clf, "classes_": self.classes_, "trained": self.trained},
            directory / "m5_emotion.joblib",
        )

    @classmethod
    def load(cls, directory: Path) -> "EmotionClassifier":
        inst = cls()
        p = directory / "m5_emotion.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.vectorizer = data["vectorizer"]
            inst.clf = data["clf"]
            inst.classes_ = list(data.get("classes_", EMOTION_LABELS))
            inst.trained = bool(data.get("trained", False))
        return inst


class SceneContinuityRanker:
    """M6: Evaluates visual, palette, lighting, and character continuity across consecutive scenes."""

    def __init__(self) -> None:
        self.model: Any = None
        self.trained = False

    def fit(self, X: np.ndarray, y: np.ndarray) -> None:
        self.model = _safe_gbdt_regressor()
        self.model.fit(X, y)
        self.trained = True

    def predict(self, pair_features: np.ndarray) -> dict[str, Any]:
        if self.model is not None and self.trained:
            score = float(np.clip(self.model.predict(pair_features.reshape(1, -1))[0], 0.0, 100.0))
        else:
            # Base heuristic: same style/lighting/color compatibility
            score = float(np.clip(45.0 + pair_features[0] * 20.0 + (1.0 - min(1.0, pair_features[1])) * 35.0, 0.0, 100.0))
        return {
            "continuity_score": round(score, 2),
            "abrupt_shift_warning": score < 55.0,
        }

    def save(self, directory: Path) -> None:
        joblib.dump({"model": self.model, "trained": self.trained}, directory / "m6_continuity.joblib")

    @classmethod
    def load(cls, directory: Path) -> "SceneContinuityRanker":
        inst = cls()
        p = directory / "m6_continuity.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.model = data["model"]
            inst.trained = bool(data.get("trained", False))
        return inst


class MotionQualityEvaluator:
    """M7: Combines VBench motion/flicker signals with deterministic animation checks."""

    @staticmethod
    def evaluate(vbench_payload: dict[str, Any], motion_intensity: float = 1.0, duration_sec: float = 4.0) -> dict[str, Any]:
        smooth = float(vbench_payload.get("motion_smoothness", 85.0))
        flicker_pen = float(vbench_payload.get("temporal_flickering_penalty", 8.0))
        subj_cons = float(vbench_payload.get("subject_consistency", 85.0))

        # Penalize jittery extreme intensities on very short clips
        excess_pen = max(0.0, (motion_intensity - 1.55) * 28.0)
        static_pen = 12.0 if duration_sec > 5.0 and float(vbench_payload.get("dynamic_degree", 70.0)) < 25.0 else 0.0

        final_score = max(0.0, min(100.0, 0.45 * smooth + 0.35 * subj_cons + 0.20 * (100.0 - flicker_pen) - excess_pen - static_pen))
        return {
            "motion_quality_score": round(final_score, 2),
            "flicker_detected": flicker_pen > 30.0 or motion_intensity > 1.75,
            "subject_stability_score": round(subj_cons, 2),
        }


class CaptionAudioSyncEvaluator:
    """M8: Deterministic + WhisperX-backed caption readability and narration sync evaluator."""

    @staticmethod
    def evaluate(
        whisper_payload: dict[str, Any],
        on_screen_text: str,
        caption_contrast: float = 82.0,
        audio_peak_db: float = -1.5,
    ) -> dict[str, Any]:
        wpm = float(whisper_payload.get("speech_wpm", 145.0))
        drift_ms = float(whisper_payload.get("max_timing_drift_ms", 45.0))
        words_in_headline = len([w for w in on_screen_text.split() if w.strip()])
        clipping = audio_peak_db > -0.1

        readability = caption_contrast - max(0, words_in_headline - 7) * 6.5
        sync_penalty = max(0.0, (drift_ms - 180.0) * 0.15) + max(0.0, abs(wpm - 145.0) - 65.0) * 0.35
        clip_penalty = 35.0 if clipping else 0.0

        score = max(0.0, min(100.0, 0.5 * max(0.0, readability) + 0.5 * 95.0 - sync_penalty - clip_penalty))
        return {
            "caption_audio_score": round(score, 2),
            "speech_wpm": round(wpm, 1),
            "max_timing_drift_ms": round(drift_ms, 1),
            "readability_score": round(max(0.0, min(100.0, readability)), 2),
            "audio_clipping": clipping,
        }


class _PairwiseScoringMLP(nn.Module):
    def __init__(self, in_dim: int = 8) -> None:
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(in_dim, 24),
            nn.ReLU(),
            nn.Linear(24, 12),
            nn.ReLU(),
            nn.Linear(12, 1),
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.net(x).squeeze(-1)


class PreferenceRankerMLP:
    """M9: Final Multi-Objective Preference Ranker trained with pairwise loss L = -y log(p) - (1-y) log(1-p)."""

    FEATURE_ORDER = [
        "relevance",
        "aesthetic",
        "clarity",
        "composition",
        "attention",
        "emotional_alignment",
        "continuity",
        "novelty",
    ]
    BASELINE_WEIGHTS = np.array([0.28, 0.18, 0.15, 0.12, 0.08, 0.07, 0.07, 0.05], dtype=np.float32)

    def __init__(self) -> None:
        self.hw = detect_hardware()
        self.net = _PairwiseScoringMLP(len(self.FEATURE_ORDER))
        self.trained = False
        self.final_loss: float | None = None

    @classmethod
    def extract_feature_vector(cls, dims: dict[str, float]) -> np.ndarray:
        return np.array([float(dims.get(k, 50.0)) / 100.0 for k in cls.FEATURE_ORDER], dtype=np.float32)

    def fit_pairwise(
        self,
        pairs_a: np.ndarray,
        pairs_b: np.ndarray,
        labels_a_preferred: np.ndarray,
        epochs: int = 120,
        lr: float = 0.01,
    ) -> dict[str, Any]:
        if len(pairs_a) == 0:
            return {"trained": False, "reason": "no_pairs"}

        torch.manual_seed(42)
        device = torch.device(self.hw.device if self.hw.device != "mps" else "cpu")
        self.net = _PairwiseScoringMLP(len(self.FEATURE_ORDER)).to(device)
        opt = torch.optim.Adam(self.net.parameters(), lr=lr, weight_decay=1e-4)

        xa = torch.tensor(pairs_a, dtype=torch.float32, device=device)
        xb = torch.tensor(pairs_b, dtype=torch.float32, device=device)
        y = torch.tensor(labels_a_preferred, dtype=torch.float32, device=device)

        self.net.train()
        last_loss = 0.0
        for _ in range(epochs):
            opt.zero_grad()
            sa = self.net(xa)
            sb = self.net(xb)
            probs = torch.sigmoid(sa - sb).clamp(1e-6, 1.0 - 1e-6)
            loss = -(y * torch.log(probs) + (1.0 - y) * torch.log(1.0 - probs)).mean()
            loss.backward()
            opt.step()
            last_loss = float(loss.item())

        self.net.eval()
        with torch.no_grad():
            sa = self.net(xa)
            sb = self.net(xb)
            preds = (torch.sigmoid(sa - sb) >= 0.5).float()
            acc = float((preds == y).float().mean().item())

        self.trained = True
        self.final_loss = round(last_loss, 5)
        return {"trained": True, "pairwise_loss": self.final_loss, "train_pairwise_accuracy": round(acc, 4)}

    def score_candidate(self, dims: dict[str, float]) -> float:
        vec = self.extract_feature_vector(dims)
        baseline = float(np.dot(vec * 100.0, self.BASELINE_WEIGHTS))
        if not self.trained:
            return round(baseline, 2)

        with torch.no_grad():
            t = torch.tensor(vec, dtype=torch.float32).unsqueeze(0)
            logit = float(self.net(t).item())
            learned_100 = 100.0 / (1.0 + math.exp(-logit))
        # Calibrated ensemble keeping baseline interpretability anchored with learned pairwise delta
        combined = 0.45 * baseline + 0.55 * learned_100
        return round(float(np.clip(combined, 0.0, 100.0)), 2)

    def predict_pairwise_prob(self, dims_a: dict[str, float], dims_b: dict[str, float]) -> float:
        if not self.trained:
            sa = self.score_candidate(dims_a)
            sb = self.score_candidate(dims_b)
            return round(1.0 / (1.0 + math.exp(-(sa - sb) * 0.12)), 4)
        va = torch.tensor(self.extract_feature_vector(dims_a), dtype=torch.float32).unsqueeze(0)
        vb = torch.tensor(self.extract_feature_vector(dims_b), dtype=torch.float32).unsqueeze(0)
        with torch.no_grad():
            p = float(torch.sigmoid(self.net(va) - self.net(vb)).item())
        return round(p, 4)

    def save(self, directory: Path) -> None:
        torch.save(
            {
                "state_dict": self.net.state_dict(),
                "trained": self.trained,
                "final_loss": self.final_loss,
            },
            directory / "m9_preference_ranker.pt",
        )

    @classmethod
    def load(cls, directory: Path) -> "PreferenceRankerMLP":
        inst = cls()
        p = directory / "m9_preference_ranker.pt"
        if p.exists():
            ckpt = torch.load(p, map_location="cpu", weights_only=True)
            inst.net.load_state_dict(ckpt["state_dict"])
            inst.net.eval()
            inst.trained = bool(ckpt.get("trained", False))
            inst.final_loss = ckpt.get("final_loss")
        return inst


ARCHETYPE_LABELS = [
    "hook_story",
    "fast_listicle",
    "visual_explainer",
    "product_showcase",
    "myth_buster",
    "cinematic_quote",
]


BLEND_MODE_LABELS = ["hero_cutout", "full_scene", "pip_card", "style_palette"]


class ReferenceSceneMatcherModel:
    """M10: Trained GBDT affinity regressor + LogisticRegression blend-mode classifier for (ref_image, scene)."""

    def __init__(self) -> None:
        self.model: Any = None
        self.blend_clf: LogisticRegression | None = None
        self.blend_classes_: list[str] = list(BLEND_MODE_LABELS)
        self.trained = False

    def fit(
        self,
        X: np.ndarray,
        y_affinity: np.ndarray,
        y_blend: list[str] | None = None,
    ) -> None:
        self.model = _safe_gbdt_regressor()
        self.model.fit(X, y_affinity)
        if y_blend and len(set(y_blend)) >= 2:
            clf = LogisticRegression(max_iter=600, C=2.5, class_weight="balanced")
            clf.fit(X, y_blend)
            self.blend_clf = clf
            self.blend_classes_ = [str(c) for c in clf.classes_]
        self.trained = True

    def predict(
        self,
        x_row: np.ndarray,
        *,
        ref_role: str = "subject",
        scene_role: str = "build",
        portrait_fit: float = 70.0,
    ) -> dict[str, Any]:
        if self.model is not None and self.trained:
            score = float(np.clip(self.model.predict(x_row.reshape(1, -1))[0], 0.0, 100.0))
            conf = float(min(0.95, 0.56 + abs(score - 50.0) / 115.0))
        else:
            clip_s = float(x_row[0]) * 100.0 if len(x_row) > 0 else 50.0
            overlap_s = float(x_row[1]) * 100.0 if len(x_row) > 1 else 25.0
            score = float(np.clip(0.65 * clip_s + 0.35 * overlap_s, 0.0, 100.0))
            conf = 0.55

        if self.blend_clf is not None and self.trained:
            probs = self.blend_clf.predict_proba(x_row.reshape(1, -1))[0]
            best_i = int(np.argmax(probs))
            blend = self.blend_classes_[best_i]
        else:
            blend = "style_palette" if ref_role == "style" else "full_scene"

        return {
            "affinity_score": round(score, 2),
            "confidence": round(conf, 3),
            "blend_mode": blend,
        }

    def save(self, directory: Path) -> None:
        joblib.dump(
            {
                "model": self.model,
                "blend_clf": self.blend_clf,
                "blend_classes_": self.blend_classes_,
                "trained": self.trained,
            },
            directory / "m10_reference_matcher.joblib",
        )

    @classmethod
    def load(cls, directory: Path) -> "ReferenceSceneMatcherModel":
        inst = cls()
        p = directory / "m10_reference_matcher.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.model = data["model"]
            inst.blend_clf = data.get("blend_clf")
            inst.blend_classes_ = list(data.get("blend_classes_", BLEND_MODE_LABELS))
            inst.trained = bool(data.get("trained", False))
        return inst


class ScriptArchetypeClassifier:
    """M11: Classifies full script narrative archetype to auto-select studio style preset."""

    PRESET_MAP = {
        "myth_buster": "Tech Myth Buster",
        "product_showcase": "Product Glow-Up",
        "fast_listicle": "3 Creator Secrets",
        "visual_explainer": "Deep Visual Explainer",
        "hook_story": "Curiosity Story Arc",
        "cinematic_quote": "Cinematic Essay",
    }

    def __init__(self) -> None:
        self.vectorizer = FeatureUnion(
            [
                ("word", TfidfVectorizer(ngram_range=(1, 2), max_features=2000, sublinear_tf=True)),
                ("char", TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), max_features=2000, sublinear_tf=True)),
            ]
        )
        self.clf = LogisticRegression(max_iter=800, C=3.0, class_weight="balanced")
        self.classes_: list[str] = list(ARCHETYPE_LABELS)
        self.trained = False

    def fit(self, texts: list[str], labels: list[str]) -> None:
        X = self.vectorizer.fit_transform(texts)
        self.clf.fit(X, labels)
        self.classes_ = [str(c) for c in self.clf.classes_]
        self.trained = True

    _gemini_cooldown_until: float = 0.0

    @staticmethod
    def _consult_gemini_cached(text: str, base_dir: Path | None = None) -> tuple[str | None, str]:
        """Cache-first Gemini API lookup for script archetype; returns (archetype_or_None, source_tag)."""
        import hashlib
        import os
        import time
        import httpx

        norm_key = hashlib.sha256(" ".join(text.lower().split()).encode("utf-8")).hexdigest()[:20]
        cache_path = (base_dir / "data" / "cache" / "archetype_gemini_cache.json") if base_dir else None
        cache_data: dict[str, str] = {}
        if cache_path and cache_path.exists():
            try:
                cache_data = json.loads(cache_path.read_text("utf-8"))
                if norm_key in cache_data and cache_data[norm_key] in ARCHETYPE_LABELS:
                    return cache_data[norm_key], "gemini_cache"
            except Exception:
                cache_data = {}

        if time.time() < ScriptArchetypeClassifier._gemini_cooldown_until:
            return None, "gemini_cooldown"

        api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        base_url = os.environ.get("GEMINI_API_BASE_URL", "").strip().rstrip("/")
        model = os.environ.get("GEMINI_MODEL", "gemini-flash-latest").strip()
        if not api_key or not base_url:
            return None, "gemini_unconfigured"

        prompt = (
            "Classify this short-form video script/topic into EXACTLY ONE archetype from: "
            + ", ".join(ARCHETYPE_LABELS)
            + '. Reply ONLY JSON {"archetype":"..."}.\nScript:\n'
            + text[:700]
        )
        try:
            resp = httpx.post(
                f"{base_url}/{model}:generateContent",
                headers={"Content-Type": "application/json", "X-goog-api-key": api_key},
                json={"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {"temperature": 0.1, "maxOutputTokens": 60}},
                timeout=4.5,
            )
            if resp.status_code == 429 or resp.status_code >= 500:
                ScriptArchetypeClassifier._gemini_cooldown_until = time.time() + 120.0
                return None, f"gemini_http_{resp.status_code}"
            if resp.status_code != 200:
                return None, f"gemini_http_{resp.status_code}"
            raw = resp.json().get("candidates", [{}])[0].get("content", {}).get("parts", [{}])[0].get("text", "")
            start, end = raw.find("{"), raw.rfind("}")
            if start >= 0 and end > start:
                parsed = json.loads(raw[start : end + 1])
                arch = str(parsed.get("archetype", "")).strip()
                if arch in ARCHETYPE_LABELS:
                    if cache_path:
                        cache_path.parent.mkdir(parents=True, exist_ok=True)
                        cache_data[norm_key] = arch
                        cache_path.write_text(json.dumps(cache_data, indent=2), encoding="utf-8")
                    return arch, "gemini_api"
        except Exception:
            ScriptArchetypeClassifier._gemini_cooldown_until = time.time() + 60.0
        return None, "gemini_unavailable"

    @staticmethod
    def _fallback_structural_guess(text: str) -> str:
        """Minimal structural guess used ONLY when trained ML confidence is low AND Gemini is unavailable."""
        import re
        if re.search(r"(?:^|\n|\s)(?:[1-9]\.|step\s+\d|scene\s+\d)", text, flags=re.I) and len(re.findall(r"\b\d+\b", text)) >= 2:
            return "fast_listicle"
        if "?" in text and len(text) < 220:
            return "visual_explainer"
        return "hook_story"

    def predict(self, text: str, *, base_dir: Path | None = None, allow_gemini: bool = True) -> dict[str, Any]:
        if self.trained:
            X = self.vectorizer.transform([text])
            probs = self.clf.predict_proba(X)[0]
            ranked = sorted(zip(self.classes_, probs), key=lambda kv: kv[1], reverse=True)
            top_arch, top_prob = ranked[0]
            if top_prob >= 0.52:
                return {
                    "archetype": top_arch,
                    "preset_label": self.PRESET_MAP.get(top_arch, "Curiosity Story Arc"),
                    "confidence": round(float(top_prob), 3),
                    "source": "m11_classifier",
                    "probabilities": {k: round(float(v), 4) for k, v in ranked[:4]},
                }
        else:
            ranked = [("hook_story", 0.4)]
            top_arch, top_prob = "hook_story", 0.4

        if allow_gemini:
            gem_arch, gem_src = self._consult_gemini_cached(text, base_dir=base_dir)
            if gem_arch:
                return {
                    "archetype": gem_arch,
                    "preset_label": self.PRESET_MAP.get(gem_arch, "Curiosity Story Arc"),
                    "confidence": 0.86,
                    "source": gem_src,
                    "probabilities": {k: round(float(v), 4) for k, v in ranked[:4]},
                }

        fallback_arch = top_arch if (self.trained and top_prob >= 0.35) else self._fallback_structural_guess(text)
        return {
            "archetype": fallback_arch,
            "preset_label": self.PRESET_MAP.get(fallback_arch, "Curiosity Story Arc"),
            "confidence": round(float(max(0.42, top_prob)), 3),
            "source": "m11_with_structural_fallback",
            "probabilities": {k: round(float(v), 4) for k, v in ranked[:4]},
        }

    def save(self, directory: Path) -> None:
        joblib.dump(
            {"vectorizer": self.vectorizer, "clf": self.clf, "classes_": self.classes_, "trained": self.trained},
            directory / "m11_archetype.joblib",
        )

    @classmethod
    def load(cls, directory: Path) -> "ScriptArchetypeClassifier":
        inst = cls()
        p = directory / "m11_archetype.joblib"
        if p.exists():
            data = joblib.load(p)
            inst.vectorizer = data["vectorizer"]
            inst.clf = data["clf"]
            inst.classes_ = list(data.get("classes_", ARCHETYPE_LABELS))
            inst.trained = bool(data.get("trained", False))
        return inst
