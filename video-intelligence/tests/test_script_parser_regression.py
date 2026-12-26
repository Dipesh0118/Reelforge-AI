"""Regression check for structured scripts using **Visual:**, (0-7 sec), End with text, and ### Production Instructions."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

SUN_SCRIPT = """# WHAT IF THE SUN DISAPPEARED FOR JUST 8 MINUTES?

**Duration:** 60 seconds
**Format:** Instagram Reel, 9:16
**Style:** Cinematic 3D animation, realistic visuals, suspenseful science explainer
**Voiceover:** Engaging, conversational, slightly mysterious

### Scene 1 (0–7 sec) — The Hook
**Voiceover:**
"What if I told you that the Sun could disappear right now... and you wouldn't even know it for the next eight minutes?"

**Visual:** A beautiful sunny city suddenly freezes. Birds hang mid-flight. People look up at the bright sky. Slowly, the Sun vanishes, but everything remains bright.

### Scene 2 (7–15 sec) — The Delay
**Voiceover:**
"That's because sunlight takes about eight minutes and twenty seconds to reach Earth. So even if the Sun vanished this instant, we'd still see its light."

**Visual:** Cinematic journey from the Sun toward Earth. A glowing beam travels through space. Show Earth rotating in the distance.

### Scene 3 (15–25 sec) — Total Darkness
**Voiceover:**
"But then... the last sunlight would disappear. Every city, every ocean, every forest would suddenly fall into darkness."

**Visual:** Aerial view of Earth transitioning from daylight to darkness. City lights switch on. Oceans become nearly invisible.

### Scene 4 (25–36 sec) — The Bigger Shock
**Voiceover:**
"And here's something even crazier. Earth wouldn't just lose its light. It would also stop following its usual orbit around the Sun."

**Visual:** Earth orbiting the Sun in a cinematic space scene. The Sun disappears, and Earth continues moving forward along a straight path.

### Scene 5 (36–48 sec) — The Aftermath
**Voiceover:**
"Without sunlight, temperatures would begin dropping. Plants would lose their energy source, and entire ecosystems would face a serious crisis."

**Visual:** Time-lapse of a darkening forest, frozen landscapes, empty greenhouses, and a city under a star-filled sky.

### Scene 6 (48–60 sec) — The Ending
**Voiceover:**
"But don't panic. Earth's atmosphere and oceans would retain heat for a while. The planet wouldn't freeze instantly. Still, one thing becomes terrifyingly clear... almost everything we know depends on a star 150 million kilometres away."

**Visual:** Camera pulls away from dark Earth into deep space. A tiny distant star glows in the darkness. End with text:

**"WE ARE MORE DEPENDENT ON THE SUN THAN WE THINK."**

### Production Instructions
- Keep the same visual identity and cinematic 3D style throughout.
- Do not portray Earth as instantly freezing.
"""


def test_ml_script_analyzer_separates_visuals_end_text_and_production_instructions() -> None:
    from decision_engine.orchestrator import VideoIntelligenceEngine

    eng = VideoIntelligenceEngine(ROOT_DIR)
    parsed = eng.analyze_script(SUN_SCRIPT, topic="What If The Sun Disappeared?", duration_seconds=60.0)

    assert len(parsed.scenes) == 6
    durations = [round(s.end_time - s.start_time, 2) for s in parsed.scenes]
    assert durations == [7.0, 8.0, 10.0, 11.0, 12.0, 12.0]

    for s in parsed.scenes:
        nar_low = s.narration.lower()
        assert "visual:" not in nar_low
        assert "end with text" not in nar_low
        assert "production instructions" not in nar_low
        assert "camera pulls away" not in nar_low

    assert parsed.scenes[5].on_screen_text == "WE ARE MORE DEPENDENT ON THE SUN THAN WE THINK."
    assert any(k in parsed.scenes[0].visual_intent.lower() for k in ("sunny city", "birds"))
    assert "deep space" in parsed.scenes[5].visual_intent.lower()
