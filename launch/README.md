# Transit — Boundless Swarm launch film

[Watch the film](https://github.com/lutr0/omp-boundless-swarm/releases/download/v0.3.0/Boundless-Swarm-Transit-v3.mp4) · 60 seconds · 1920 × 1080 · 60 fps · Original score: *Second Light*

This is an edited replay of a known planet’s orbital period, not a discovery or a real-time benchmark. The soundtrack is instrumental. The words below appear on screen. The [Tern timeline](signal.lua) uses two beats per second.

## Script

| Time | Picture and dialogue |
| --- | --- |
| 00:00 | A planet crosses a star. `/swarm Find a second planet around Kepler-10.` |
| 00:04 | **Scout:** “MAST is your archive—it holds Kepler's light curves.” **Method:** “Use box-fitting to find repeating dips in starlight.” **Grid:** “Coarse period grids can miss the true transit period.” |
| 00:09 | Ten quarters, six checks each. Search, Skeptic, Tester and Archive bring the team to 64. |
| 00:13 | The folded light curve shows 32,144 readings. The first planet dims the star every 20.1 hours. |
| 00:16 | **Search:** “I masked the first planet. A dip repeats every 22.65 days.” |
| 00:20 | TypeSafe Jev matches the finding to assignments. Only Skeptic and Tester receive it. The Swarm Board shows the receipt: 2 of 63. |
| 00:28 | **Skeptic → Tester:** “Do odd and even dips match in depth?” The odd and even curves separate. |
| 00:35 | **Tester → Search:** “One dip is deep, the other is basically flat.” |
| 00:38 | **Search → Skeptic:** “Test 45.29 days; yes, twice is plausible.” |
| 00:41 | **Skeptic → Orchestrator:** “Test 45.29 days against predicted dips in later data.” |
| 00:44 | A builder refines the frequency grid by 12×. A verifier checks later observations. |
| 00:48 | Seven covered predictions, seven dips, two gaps. |
| 00:52 | NASA catalog match: Kepler-10 c. Recovered orbital period: 45.29 days. |
| 00:56 | **Boundless Swarm.** Scale the team. Keep the signal. `/swarm <goal>` |

## Replay and render

From the repository root, `bash launch/render.sh --replay` runs the actual Swarm engine under Bun with [recorded inputs](data/). No accounts, API calls, raw telescope files or running Tern session are needed. The replay checks the route, follow-up turns and seven covered events. It does not repeat model inference. The 64-agent wave uses recorded assessments of precomputed measurements; the numerical search is in [transit.py](transit.py).

For the visuals, use a Tern build with `tern film`, Python 3 with NumPy, Pillow and Pycairo, and the Adwaita Sans and Mono fonts. If `tern` is a wrapper that depends on your home directory, set `TERN_REAL_BIN` to the absolute path of the executable. The renderer uses a private fixture home.

```sh
bash launch/render.sh --sheet     # contact sheet
bash launch/render.sh --preview   # silent draft
bash launch/render.sh             # full film with original score; requires FFmpeg
```

The output directory is `outputs/transit/render/`. Edit [plates.py](plates.py) for artwork and captions, [signal.lua](signal.lua) for timing and camera moves, and [score.py](score.py) for the synthesized score.

Optional: `bash launch/render.sh --proof` uses curl, sha256sum and uv to download public [Kepler](https://archive.stsci.edu/missions-and-data/kepler) light curves for KIC 11904151, verify their checksums, and recompute the [box-fitting search](https://docs.astropy.org/en/stable/timeseries/bls.html) and later-quarter checks. It writes only under `outputs/transit/` and does not replace the film’s recorded inputs. The [method paper](https://arxiv.org/abs/astro-ph/0206099) and archived source excerpts are linked in [voices.json](data/voices.json).
