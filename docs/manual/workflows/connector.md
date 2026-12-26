# Connector

The connector lets an accessory, such as the LED strip or the pan-tilt platform, work together with the open app. Each can run the other's commands, so a pattern sweep or a calibration runs by itself.

## Connect an accessory

1. Click the plug in any window's title bar and set **Listen** to **This Mac** or **LAN**. The window closes when you use another one; pin it to keep it open.
2. Choose **This Mac** when the accessory's page runs on this computer, or **LAN** when it runs on another device.
3. Copy the address and paste it into the accessory's page.
4. The accessory appears in the window, and the plug shows how many are connected.

Open the app that the accessory works with. Its commands are listed there while its window is open. Hover over a struck-through command to see why it cannot run now.

Switch the connector off when you are done. While it is on, any web page open on this Mac can control the app, and with **LAN** so can every device on the network.

Some accessories wait for the app instead, such as a TeleCanvas server. Type their address into the field under the list and click **+**. The app keeps trying until it reaches them; an amber sign with a reason shows while it cannot. The arrow button tries at once, the cross stops trying.

## Run and stop commands

A command that needs no arguments has a run button. One that moves hardware takes two clicks: the first turns the button blue, the second, within 3 seconds, runs it.

A command you run here has no time limit: it runs until it finishes or you stop it. To stop a running command, click the square inside its spinner, beside the accessory or in the log. A stopped command can stay unavailable for a moment while the accessory finishes.

## Read the log

The log shows who ran what, with which arguments, how long it took and why it failed. Click a row for its details, or an accessory to see only its operations. The buttons above the log open it in its own window and export it.

## Example: one capture per pattern

1. Open [MirrorLink](./mirror-link.md), set up the scan and start it.
2. Connect the strip's page and start its sweep there.
3. For each pattern the strip shows it, runs **capture** and waits for the images before it shows the next. It can also change the scan settings between sweeps.

The captures go to a numbered folder in your default save folder. Each holds the images and an `accessories.json` with what the strip reported and the note it sent.

## Example: calibration with a pan-tilt platform

1. Open [Extrinsic Calibration](./calibrate-extrinsic.md#collect-poses-with-a-pan-tilt-platform) and connect the platform's page.
2. Click **Limits**, then **Grid**, or start the same steps from the platform's page.

## Other programs

HTTP clients use the same address and commands through the [Agent API](../../spec/orchestration/agent-api.md). Turn on **Code** to let one also run JavaScript in the app until you quit it, then copy its connection and token with the button beside the switch.

A program that starts a long command, such as a calibration grid, can wait only until the app accepts it and ask for the outcome later.

An accessory confirms twice: at once when it accepts a command, and again when it has finished. One that does not confirm within 2 seconds shows as `no_ack` in the log; check that its page is still open and running, and that it uses the current client.

To write your own accessory page, see [Connector messages and rules](../../spec/orchestration/connector.md).
