# Telemetry

Open **Apps → Telemetry**, choose **Telemetry** under **Utilities** in Welcome, or click the broadcast icon in an app's title bar. FoveaCam starts the listener at launch. It continues receiving data when you close the Telemetry window or switch apps.

## Connect a client

Open **Listener settings** in the Telemetry toolbar. **Port 0** selects an available port at launch. Enter a fixed port when your clients need a stable address. The listener starts on loopback by default. Enable **LAN access** for another device on your network and use the FoveaCam computer's LAN address.

**Trust LAN** is on by default. Any client that reaches the listener can read, publish, or clear telemetry while it is on. Turn it off to require a paired client key, including for clients on the same computer. Telemetry accepts browser clients from any origin in both modes.

Choose **Apply**, then use the link icon to copy the telemetry HTTP and WebSocket base URLs and FoveaCam installation details. For a client on another device, replace `127.0.0.1` in the copied URLs with a LAN address shown in the toolbar. Append the topic to the relevant base URL. The accessory connector and the Agent API share the listener, which runs only while the connector is on.

With **Trust LAN** off, submit a pairing request from the client and open **Clients** in FoveaCam. Compare the fingerprint with the one shown by the client, then choose **Approve**. The client keeps its private key and can reconnect across FoveaCam launches. Choose **Revoke** on an approved client to close its authenticated connections and require a new approval. Current BlinkCode WebUIs that ask for a telemetry token can publish with Trust LAN on. [Telemetry API](../../spec/orchestration/telemetry.md)

## Inspect data

- **Traffic** lists timestamped Rx and Tx items. Filter by direction or search by operation, topic, or peer. Select an item to inspect its origin and retained data. Pause freezes the list while the listener continues receiving.
- **Topics** shows the retained entries for each topic. Select one to view its latest payload, or choose **History** to browse older entries.
- **Connections** shows active WebSockets. Select a peer to see its address, topic, connection time, and paired client when available.

History and traffic are bounded and held in memory for the current FoveaCam launch.

## BlinkCode in captures

Enable publishing in the BlinkCode WebUI and check **Topics** for `blinkcode/strip/<serial>`. FoveaCam captures automatically save the latest report for every retained strip topic. Each Checker sample and frozen decoder frame keeps the reports available when FoveaCam requested that frame's metadata. MirrorLink recordings include reports that arrive while recording, including from strips first seen after the recording starts.

Check the report's timestamp, strip serial, state and confirmation before using it to interpret a frame. These reports describe what BlinkCode observed, and their timestamps are separate from the frame's exposure. [Capture telemetry format](../../spec/orchestration/external-telemetry-consumers.md#blinkcode-strip-pattern)
