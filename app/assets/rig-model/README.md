# Rig model

`duo.glb` is the rig as the Welcome window shows it. **It is private and is never committed**: this folder
holds only how to make it. A build with the file has the model in the Welcome window's lazy chunk, so such
a build is not to be published either. A build without it shows the picture instead.

The app expects **metres**, +Y up, +Z where the cameras look, +X the rig's left, and these nodes:

| Node | What |
| --- | --- |
| `backpack` | The controller with its enclosure and USB hub |
| `centre` | The wide camera and its lens |
| `left`, `right` | A whole fovea module: housing, window, frame, mirror, camera and lens |
| `body` | Only what belongs to none of them |

A missing part is drawn as a ghost, so a part holds everything that is to vanish with it. Windows are
transparent materials of their part.

Any `duo.glb` with these nodes will do, whatever made it. With CadJS, on a copy of the model's folder:

```sh
cp -Rp "<model folder>" model
node "<cadjs>/src/cli.mjs" build model/<assembly>.asm.ts out
node convert.mjs model out/assembly.json parts.json duo.glb
```

`parts.json` names the bodies of the nodes and is as private: `{ "turn": degrees, "nodes": { "left":
["<body>", …], … }, "copies": { "<copy>": "<original>" } }`. The one last used is in the `asset.extras.parts`
of `duo.glb`, beside the times of the source files.

`convert.mjs` stops when a named body is gone, merges what looks alike, removes detail below 0.12 mm and
every face that cannot be seen from outside, and prints what is left: keep it under 2 MB.
