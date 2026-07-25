# Bundled device profiles

Ready-made layouts for the **Ulanzi D100H / KEHWIN Dial_Lite** (7 keys + 1 dial). Import from Studio: **Profile menu → Import**, then pick the file.

| File | Dial | Keys |
|---|---|---|
| `flexradio-d100h-default.ulanziDeckProfile` | VFO Tune (press → RIT) | MOX · Band ▲ · Mode · RIT CLR · **Dial Mode** · TUNE · Band ▼ |
| `flexradio-d100h-rit.ulanziDeckProfile` | RIT Tune | MOX · Band ▲ · RIT · Slice · Mode · TUNE · Band ▼ |

The default is the everyday layout: the dial does both jobs, since pressing it switches between VFO and RIT. **Dial Mode** sits at `1_2`, right beside the encoder at `0_2`, on purpose — the D100H's dial has no screen, so that key is where you see whether you're tuning VFO or RIT and what the RIT offset currently is.

The second profile is for when you'd rather not share: the dial is permanently RIT, and VFO duty moves to the band keys. Swapping between the two is also just a drag — pull **RIT Tune** onto the dial from the action picker.

## Regenerating

Both files are generated, not hand-edited:

```bash
pwsh scripts/Build-Profiles.ps1
```

The layouts live in the `$LAYOUTS` table at the top of that script — edit there, rerun, done. Fresh GUIDs are minted on every build, so a rebuilt profile imports alongside an old one rather than silently replacing it.

## File format

A `.ulanziDeckProfile` is a ZIP archive with a literal `#Version: 2` line glued on the front, so ordinary ZIP tools reject it until you strip the first 12 bytes. Inside:

```
<profileGuid>.ulanziProfile/
  manifest.json              device model + page list
  profile-icon.png           thumbnail in Studio's profile list
  Profiles/<pageGuid>/
    manifest.json            the actual key assignments
    Files/                   (empty — Studio fills these on demand)
    Images/                  (empty)
```

Key addresses are `<col>_<row>`. On the D100H the dial sits at `0_2` and the seven keys occupy the rest of the 3×3 grid.
