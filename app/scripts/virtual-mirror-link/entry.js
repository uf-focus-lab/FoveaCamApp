// The same preview build can replay MirrorLink or start another app window
// against the browser-only fixture transport.
import "./preview-pos-view.css";

const query = new URLSearchParams(location.search);
if (query.has('connector')) {
  const { mountConnectorPreview } = await import('./connector-fixture');
  await mountConnectorPreview(query);
} else if (query.has('app') || query.has('window')) {
  await import('./source-fixture.js');
} else {
  await import('./main.js');
}
