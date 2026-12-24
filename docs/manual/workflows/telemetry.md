# Connector

Click the plug in any window's title bar and switch the connector on. Copy the address into the accessory's page, such as the strip or the pan-tilt platform. The accessory then appears in the popup, can run the commands listed under the open app, and offers its own. Choose **LAN** when the accessory runs on another device, and switch the connector off when you are done: while it is on, any program that reaches it can control the app. The log at the bottom shows who ran what, how long it took and why it failed; click a row for the details, or open the log in its own window. A command that needs no arguments has a run button. [Connector messages and rules](../../spec/orchestration/connector.md)

The Agent API and [telemetry](../../spec/orchestration/telemetry.md) use the same address and run only while the connector is on. Turn on **Code** to let an Agent client run JavaScript in the app for this launch, then copy its connection and token with the button beside it.

## BlinkCode in captures

Switch the connector on and enable publishing in the BlinkCode WebUI. FoveaCam captures automatically save the latest report for every retained strip topic. Each Checker sample and frozen decoder frame keeps the reports available when FoveaCam requested that frame's metadata. MirrorLink recordings include reports that arrive while recording, including from strips first seen after the recording starts.

Check the report's timestamp, strip serial, state and confirmation before using it to interpret a frame. These reports describe what BlinkCode observed, and their timestamps are separate from the frame's exposure. [Capture telemetry format](../../spec/orchestration/external-telemetry-consumers.md#blinkcode-strip-pattern)
