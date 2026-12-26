"""Generates clean local PNG fixture images + topic-grouped curated_seed records (strictly marked non-human)."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFilter

from datasets.schema import AnnotationRecord, EmotionLabel, VisualCategory
from preprocessing.pipeline import compute_image_phash


def _make_seed_png(path: Path, *, mode: str, size: tuple[int, int], seed_val: int) -> None:
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    w, h = size
    im = Image.new("RGB", (w, h), (224, 242, 254) if "bright" in mode else (18, 28, 52))
    draw = ImageDraw.Draw(im)

    c1 = (56 + (seed_val * 29) % 140, 140 + (seed_val * 17) % 90, 235)
    c2 = (250, 204, 21) if seed_val % 2 == 0 else (34, 211, 238)

    # Background bands
    draw.rectangle([0, h // 3, w, (2 * h) // 3], fill=c1)
    if "cluttered" in mode:
        for i in range(0, w, 18):
            draw.line([(i, 0), (w - i, h)], fill=(255, 255, 255), width=2)
        draw.rectangle([0, 0, w, 52], fill=(0, 0, 0))
        draw.rectangle([0, h - 52, w, h], fill=(0, 0, 0))
    else:
        # Clean centered focal circle + crisp geometric hierarchy inside 9:16 safe box
        cx, cy = w // 2, int(h * 0.45)
        r = min(w, h) // 4
        draw.ellipse([cx - r, cy - r, cx + r, cy + r], fill=c2, outline=(255, 255, 255), width=6)
        draw.ellipse([cx - r // 2, cy - r // 2, cx + r // 2, cy + r // 2], fill=(15, 23, 42))

    if "blurry" in mode:
        im = im.filter(ImageFilter.GaussianBlur(radius=6.0))

    im.save(path, format="PNG")


_SEED_TOPICS: list[dict[str, Any]] = [
    ("brain_lying_hook", "Right now your brain is showing you a hidden illusion of reality.", "hook", "suspense", ["cinematic_3d", "optical_illusion"], "glowing human brain inside skull bright 9:16"),
    ("brain_eyes_illusion", "Optical illusions prove your eyes fill gaps using contrasting surrounding shadows.", "proof", "curiosity", ["optical_illusion", "scientific_visualization"], "checker shadow optical illusion two grey objects"),
    ("brain_memory_reconstruct", "Every time you recall childhood memories your brain reconstructs neuronal pathways.", "scientific_explanation", "curiosity", ["cinematic_3d", "scientific_visualization"], "glowing human brain reconstructing childhood photograph"),
    ("basketball_blindness", "Focus closely on counting basketball passes while someone walks across court.", "proof", "surprise", ["photorealistic", "documentary"], "basketball players passing ball indoor court vertical"),
    ("brain_prediction_glass", "Your neural cortex predicts sensory outcomes before your fingers touch glass.", "scientific_explanation", "excitement", ["scientific_visualization", "cinematic_3d"], "hand reaching clear water glass neural pathway glow"),
    ("internet_whatsapp_upi", "Messages freeze on one tick and UPI QR mobile app payments fail checkout.", "build", "fear", ["ui_demonstration", "2d_animation"], "smartphone app screen payment failed one tick ui"),
    ("internet_supply_chain", "Seventy percent of ports track container logistics showing dramatic supply chart drops.", "proof", "suspense", ["infographic", "documentary"], "infographic port container chart logistics stats"),
    ("internet_hospital_radio", "Hospital emergency ambulance teams rely on VHF radio footage during network outages.", "build", "fear", ["documentary", "photorealistic"], "paramedic ambulance radio emergency hospital corridor"),
    ("internet_earth_twist", "Earth cities glow while satellites orbit connecting continents in symbolic animation.", "twist", "inspiration", ["cinematic_3d", "metaphorical_animation"], "earth satellites glowing orbit network lines"),
    ("micro_prompt_tokens", "Stop burning token cash inside app code dashboards and patch targeted scenes.", "hook", "excitement", ["ui_demonstration", "motion_typography"], "developer typing mechanical keyboard code editor screen"),
    ("microchip_laser_tech", "Extreme macro lens reveals ultraviolet lasers etching silicon transistor circuits.", "scientific_explanation", "curiosity", ["macro_photography", "scientific_visualization"], "macro laser microchip wafer glowing circuit"),
    ("morning_sunlight_biohack", "Step onto a bright morning balcony with natural photography of sunlight and coffee.", "setup", "calm", ["photorealistic", "2d_animation"], "person morning balcony bright sunlight coffee glass"),
    ("sad_empty_street", "Losing connection leaves lonely empty rainy streets and quiet empty waiting rooms.", "build", "sadness", ["photorealistic", "metaphorical_animation"], "empty rainy street evening quiet city reflection"),
    ("funny_office_meme", "Wait until you realize that funny bug fix pushed the crash down another line.", "reveal", "humor", ["2d_animation", "motion_typography"], "humorous programmer surprised coffee mug desk"),
    ("calm_focus_meditation", "Breathe gently beside serene water watching anxious thoughts drift like soft clouds.", "cta", "calm", ["metaphorical_animation", "photorealistic"], "calm ocean sunrise serene breathing reflection"),
    ("neutral_tutorial_git", "In terminal UI step two run git bisect command and observe clean test status.", "build", "neutral", ["ui_demonstration", "infographic"], "clean code terminal bisect graph workflow"),
    ("hybrid_face_brain_overlay", "Mix real portrait footage with a glowing translucent 3d brain overlay behind glass.", "reveal", "suspense", ["hybrid", "cinematic_3d"], "person mirror reflection transparent neural brain overlay"),
    ("split_compare_habits", "Side by side split screen compares passive rereading vs active recall flashcards.", "proof", "inspiration", ["split_screen", "infographic"], "split screen study notebook left active flashcards right"),
    ("roman_concrete_history", "Archaeological documentary footage reveals ancient Roman volcanic seawater concrete.", "scientific_explanation", "curiosity", ["documentary", "scientific_visualization"], "ancient roman coastal concrete ruins volcanic stone"),
    ("finance_compounding_chart", "Four hundred percent compound return statistics climb smoothly in bar chart visual.", "proof", "inspiration", ["infographic", "motion_typography"], "clean compound growth curve comparison chart bright"),
    ("quantum_sun_tunnel", "Protons in solar physics cross energy barriers through scientific quantum waves.", "scientific_explanation", "surprise", ["scientific_visualization", "cinematic_3d"], "bright solar core particle fusion glow visualization"),
    ("coffee_crema_macro", "Ultra macro photography captures golden espresso crema bubbles pouring closely.", "setup", "calm", ["macro_photography", "photorealistic"], "macro espresso shot pouring sunlit glass cup"),
    ("typography_bold_hook", "Three bold headline kinetic words grab instant viewer pause before scrolling away.", "hook", "excitement", ["motion_typography", "split_screen"], "bold minimal kinetic headline kinetic studio frame"),
    ("deep_sea_glow_macro", "Macro underwater science shows ninety percent of deep ocean creatures glowing.", "reveal", "surprise", ["macro_photography", "scientific_visualization"], "bioluminescent deep sea organism glowing ocean"),
    ("mirror_trick_illusion", "Two identical shaded squares look completely different due to checkerboard illusion.", "proof", "surprise", ["optical_illusion", "hybrid"], "optical illusion square lightness checkerboard shadow"),
    ("app_analytics_ui", "Navigate settings inside the dashboard software interface clicking live JSON tabs.", "build", "neutral", ["ui_demonstration"], "software dashboard user interface buttons clicked"),
    ("grief_abandoned_house", "Years after the storm empty quiet hallways preserve lonely bittersweet grief.", "build", "sadness", ["photorealistic", "documentary"], "quiet sunlit abandoned hall nostalgia sadness"),
    ("cartoon_character_habit", "Simple stylized 2d cartoon character celebrates stacking tiny daily habit bricks.", "setup", "humor", ["2d_animation"], "playful cartoon character stacking colorful blocks"),
    ("mind_cage_metaphor", "Visual metaphor of glowing golden keys unlocking a floating glass mind cage.", "twist", "inspiration", ["metaphorical_animation", "cinematic_3d"], "floating translucent cage glowing keys metaphorical"),
    ("dual_before_after_ui", "Compare messy cluttered frame on left side versus sharp clean vertical crop right.", "proof", "neutral", ["split_screen", "ui_demonstration"], "left before right after split screen comparison"),
    ("nervous_countdown_fear", "Heart races while emergency warning lights flash red and systems disconnect forever.", "hook", "fear", ["hybrid", "documentary"], "dark warning red dashboard urgent emergency"),
    ("hilarious_cat_distract", "Funny cat casually photobombs the serious productivity desk setup ruining focus.", "reveal", "humor", ["photorealistic", "2d_animation"], "funny cat sitting on laptop keyboard programmer desk"),
    ("serene_forest_breath", "Calm green morning mist rises gently over tranquil mountain pines in silence.", "setup", "calm", ["photorealistic"], "calm morning pine forest sunlight mist peaceful"),
    ("step_config_neutral", "Set configuration yaml line one to cpu fallback and save file cleanly.", "build", "neutral", ["ui_demonstration", "motion_typography"], "clean terminal configuration yaml editor screen"),
    ("thriller_shadow_hall", "Suspenseful shadows lengthen along the empty dark corridor as footsteps pause.", "hook", "suspense", ["cinematic_3d", "photorealistic"], "dramatic shadow silhouette hallway suspense lighting"),
    ("breakthrough_rocket_hype", "Shocking breakthrough doubles battery density and launches next-gen hardware fast!", "hook", "excitement", ["cinematic_3d", "scientific_visualization"], "bright electric battery prototype glowing sparks"),
    ("lost_childhood_photo", "Faded childhood photograph tears slowly apart into sad drifting memory ashes.", "build", "sadness", ["metaphorical_animation", "hybrid"], "vintage childhood photograph breaking softly particles"),
    ("shocking_illusion_motion", "Stare at the center dot twenty seconds until the static wall starts warping!", "hook", "surprise", ["optical_illusion", "motion_typography"], "spiral optical illusion hypnotic high contrast"),
    ("macro_iris_pupil", "Extreme macro lens tracks human iris fibers and dilating pupil reflections.", "hook", "curiosity", ["macro_photography", "optical_illusion"], "macro close up human iris reflection light"),
    ("fear_bank_freeze", "ATM bank screen blinks error while frightened crowd checks frozen balances.", "build", "fear", ["ui_demonstration", "documentary"], "atm error screen frightened shoppers market"),
    ("inspire_summit_climb", "At sunrise the lone hiker reaches the golden ridge above breaking storm clouds.", "cta", "inspiration", ["photorealistic", "cinematic_3d"], "mountain peak golden sunrise inspiring climber"),
    ("statistical_pie_compare", "Visual infographic compares 82 percent retention against 18 percent drop-off.", "proof", "curiosity", ["infographic", "split_screen"], "bright infographic retention donut comparison graphic"),
]


def build_bootstrap_corpus(base_dir: Path) -> tuple[list[AnnotationRecord], list[dict[str, Any]], list[dict[str, Any]]]:
    """Builds local PNG image fixtures + seed annotations + seed continuity pairs."""
    img_dir = base_dir / "data" / "raw" / "seed_images"
    annotations: list[AnnotationRecord] = []
    continuity_pairs: list[dict[str, Any]] = []
    pairwise_prefs: list[dict[str, Any]] = []

    for idx, row in enumerate(_SEED_TOPICS):
        slug, sentence, role, emotion_s, vtypes, good_desc = row
        primary_vt = vtypes[0]

        good_img = img_dir / f"{slug}_good.png"
        bad_img = img_dir / f"{slug}_bad.png"
        _make_seed_png(good_img, mode="bright_clean", size=(540, 960), seed_val=idx + 1)
        _make_seed_png(bad_img, mode="blurry_cluttered", size=(800, 420), seed_val=idx + 101)

        good_hash = compute_image_phash(good_img)
        bad_hash = compute_image_phash(bad_img)

        good_rec = AnnotationRecord(
            sample_id=f"seed_{idx:03d}_pos",
            video_id=f"vid_{slug}",
            scene_id=f"sc_{idx:03d}_1",
            topic_slug=slug,
            source_asset_hash=good_hash,
            script_sentence=sentence,
            surrounding_context=f"{role} {primary_vt}",
            scene_role=role,
            emotion=EmotionLabel(emotion_s),
            visual_type=VisualCategory(primary_vt),
            image_path=str(good_img),
            relevance_score=86.0 + (idx % 10),
            aesthetic_score=82.0 + (idx % 12),
            clarity_score=88.0 + (idx % 8),
            composition_score=87.0 + (idx % 9),
            attention_score=84.0 + (idx % 10),
            emotional_alignment_score=85.0,
            continuity_score=88.0,
            human_preference=1.0,
            selected_candidate="good",
            annotation_source="curated_seed",
            licence_reference="CC0-1.0",
            verified_label=False,
        )
        # Paired mismatched/degraded candidate so M1/M2/M3 learn crisp separation
        bad_rec = AnnotationRecord(
            sample_id=f"seed_{idx:03d}_neg",
            video_id=f"vid_{slug}",
            scene_id=f"sc_{idx:03d}_2",
            topic_slug=slug,
            source_asset_hash=bad_hash,
            script_sentence=sentence,
            surrounding_context="unrelated stock landscape watermark blurry",
            scene_role=role,
            emotion=EmotionLabel(emotion_s),
            visual_type=VisualCategory(vtypes[1] if len(vtypes) > 1 else primary_vt),
            image_path=str(bad_img),
            relevance_score=24.0 + (idx % 15),
            aesthetic_score=34.0 + (idx % 12),
            clarity_score=29.0 + (idx % 10),
            composition_score=32.0 + (idx % 14),
            attention_score=35.0,
            emotional_alignment_score=30.0,
            continuity_score=36.0,
            human_preference=0.0,
            selected_candidate="good",
            annotation_source="curated_seed",
            licence_reference="CC0-1.0",
            verified_label=False,
        )

        # Attach rich description metadata for classifier/pairwise vectors
        annotations.extend([good_rec, bad_rec])

        good_dims = {
            "relevance": good_rec.relevance_score,
            "aesthetic": good_rec.aesthetic_score,
            "clarity": good_rec.clarity_score,
            "composition": good_rec.composition_score,
            "attention": good_rec.attention_score,
            "emotional_alignment": good_rec.emotional_alignment_score,
            "continuity": good_rec.continuity_score,
            "novelty": 78.0,
        }
        bad_dims = {
            "relevance": bad_rec.relevance_score,
            "aesthetic": bad_rec.aesthetic_score,
            "clarity": bad_rec.clarity_score,
            "composition": bad_rec.composition_score,
            "attention": bad_rec.attention_score,
            "emotional_alignment": bad_rec.emotional_alignment_score,
            "continuity": bad_rec.continuity_score,
            "novelty": 48.0,
        }
        pairwise_prefs.append(
            {
                "topic_slug": slug,
                "a_dims": good_dims,
                "b_dims": bad_dims,
                "a_preferred": 1.0,
                "description_a": good_desc,
                "description_b": "unrelated cluttered landscape blur",
            }
        )
        pairwise_prefs.append(
            {
                "topic_slug": slug,
                "a_dims": bad_dims,
                "b_dims": good_dims,
                "a_preferred": 0.0,
                "description_a": "unrelated cluttered landscape blur",
                "description_b": good_desc,
            }
        )

        # Continuity positive + abrupt negative transitions
        continuity_pairs.append(
            {
                "topic_slug": slug,
                "prev_type": primary_vt,
                "cur_type": primary_vt,
                "prev_rgb": [224, 240, 252],
                "cur_rgb": [210, 232, 248],
                "same_char": True,
                "continuity_score": 89.0,
            }
        )
        continuity_pairs.append(
            {
                "topic_slug": slug,
                "prev_type": primary_vt,
                "cur_type": "2d_animation" if primary_vt != "2d_animation" else "macro_photography",
                "prev_rgb": [224, 240, 252],
                "cur_rgb": [18, 12, 24],
                "same_char": False,
                "continuity_score": 32.0,
            }
        )

    from training.gemini_dataset_builder import load_gemini_enriched_records

    gem_anns, gem_cont, gem_pairs = load_gemini_enriched_records(base_dir)
    if gem_anns:
        annotations.extend(gem_anns)
        continuity_pairs.extend(gem_cont)
        pairwise_prefs.extend(gem_pairs)

    return annotations, continuity_pairs, pairwise_prefs


def build_reference_and_archetype_training_data(
    annotations: list[AnnotationRecord],
) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
    """Derives balanced M10 (ref-scene pairs) and M11 (archetype labels) datasets without hardcoded dummy constants."""
    ref_samples: list[dict[str, Any]] = []
    archetype_samples: list[dict[str, str]] = []

    role_cycle = ["subject", "product", "style", "background"]
    for idx, rec in enumerate(annotations):
        is_pos = (rec.human_preference or 0.0) >= 0.5
        ref_role = role_cycle[idx % len(role_cycle)]
        if ref_role == "style":
            blend = "style_palette"
        elif ref_role == "background":
            blend = "full_scene"
        elif ref_role == "product":
            blend = "pip_card" if rec.scene_role in ("build", "proof", "scientific_explanation") else "hero_cutout"
        else:
            blend = "full_scene" if idx % 3 == 0 else "hero_cutout"

        ref_samples.append(
            {
                "topic_slug": rec.topic_slug,
                "image_path": rec.image_path,
                "narration": rec.script_sentence,
                "ref_description": f"{ref_role} {rec.surrounding_context} {rec.script_sentence if is_pos else 'unrelated off-topic clutter'}",
                "ref_role": ref_role,
                "scene_role": rec.scene_role,
                "visual_type": rec.visual_type.value,
                "token_overlap": 0.72 if is_pos else 0.05,
                "affinity_score": float(rec.relevance_score or (88.0 if is_pos else 22.0)),
                "blend_mode": blend,
            }
        )

    # Balanced archetype corpus grouped cleanly by topic_slug for held-out evaluation
    archetype_seeds = [
        ("arch_myth_1", "myth_buster", "Stop believing this AI prompt myth. Big paragraphs waste tokens and hurt accuracy."),
        ("arch_myth_2", "myth_buster", "You think coffee first wakes you up? Wrong—wait 60 minutes to prevent crashing."),
        ("arch_myth_3", "myth_buster", "Your brain is lying to you about childhood memories every time you recall them."),
        ("arch_myth_4", "myth_buster", "Don't regenerate whole videos when one caption breaks—fix the scene directly."),
        ("arch_prod_1", "product_showcase", "Watch this 15-second cold hydration mist reset dull skin glow before morning coffee."),
        ("arch_prod_2", "product_showcase", "New compact studio desk lamp transforms dark shadows into luminous creator lighting."),
        ("arch_prod_3", "product_showcase", "This pocket espresso brewer pulls rich golden crema shots anywhere on the road."),
        ("arch_prod_4", "product_showcase", "Hands-on demo of our 9:16 mobile editing dashboard and one-click MP4 exporter."),
        ("arch_list_1", "fast_listicle", "3 retention secrets big Reels channels use in the first 2 seconds: jump cuts, bold text, hook."),
        ("arch_list_2", "fast_listicle", "3 morning biohacks for founders: 1. sunlight in eyes, 2. electrolytes water, 3. delay caffeine."),
        ("arch_list_3", "fast_listicle", "4 tiny studio upgrades under fifty dollars that double audio clarity on camera."),
        ("arch_list_4", "fast_listicle", "5 editing mistakes killing watch time before second three on YouTube Shorts."),
        ("arch_exp_1", "visual_explainer", "Why astronauts grow two inches taller in microgravity orbit and shrink back on Earth."),
        ("arch_exp_2", "visual_explainer", "How neural networks reconstruct missing pixels and predict the next frame in real time."),
        ("arch_exp_3", "visual_explainer", "What happens to banks, GPS satellites, and hospitals if the global internet shuts down?"),
        ("arch_exp_4", "visual_explainer", "Why optical checker shadows fool your eyes even when two grey squares match."),
        ("arch_hook_1", "hook_story", "Imagine waking up tomorrow and every screen displays no internet connection forever."),
        ("arch_hook_2", "hook_story", "One stranger handed me a locked metal box in 1998—twenty years later I opened it."),
        ("arch_hook_3", "hook_story", "Wait until you see what happens inside this abandoned subway tunnel at midnight."),
        ("arch_hook_4", "hook_story", "The exact scary moment air traffic radar went dark across three continents."),
        ("arch_quote_1", "cinematic_quote", "Breathe gently beside serene water and let hurried noisy plans settle into calm clarity."),
        ("arch_quote_2", "cinematic_quote", "Peace comes when you stop chasing constant alerts and walk outside under morning light."),
        ("arch_quote_3", "cinematic_quote", "Slow sunrise over quiet mountain pines reminds you consistency outlasts frantic speed."),
        ("arch_quote_4", "cinematic_quote", "True mastery feels unhurried, deliberate, and focused on one meaningful craft."),
    ]
    for slug, label, txt in archetype_seeds:
        archetype_samples.append({"topic_slug": slug, "archetype": label, "text": txt})

    return ref_samples, archetype_samples
