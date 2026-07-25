# Bundled device profiles

Ready-made layouts for the **Ulanzi D100H / KEHWIN Dial_Lite** (7 keys + 1 dial). Import from Studio: **Profile menu → Import**, then pick the file.

| File | Dial | Keys |
|---|---|---|
| `flexradio-d100h-default.ulanziDeckProfile` | VFO Tune | MOX · Band ▲ · RIT ▲ · RIT ▼ · Mode · RIT CLR · Band ▼ |
| `flexradio-d100h-rit.ulanziDeckProfile` | RIT Tune | MOX · Band ▲ · RIT · Slice · Mode · TUNE · Band ▼ |

Two variants because the D100H has exactly one encoder and there are two things worth putting on it. The default keeps the dial on the VFO — the everyday layout, with RIT worked from the ▲▼ keys. The RIT variant hands the dial to RIT, which is what you want when you're chasing a drifting DX station or working split, and moves VFO duty to the band keys.

Swapping between them is also just a drag: pull **RIT Tune** onto the dial from the action picker and the profile is the other one.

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
