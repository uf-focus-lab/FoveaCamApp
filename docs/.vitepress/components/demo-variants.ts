type ChildDescriptor = {
  title: string;
  query: Record<string, string>;
  snapshotTitle?: (snapshot: unknown) => string | undefined;
};

type Variant = {
  title: string;
  page: string;
  query: Record<string, string>;
  children: ReadonlyMap<string, ChildDescriptor>;
};

const mirrorLinkPage = '/__internal-preview/mirror-link/index.html';
const originalPage = '/__internal-preview/source-ui/index.html';

const decoderChildren = new Map<string, ChildDescriptor>(
  (['left', 'right'] as const).map(side => [
    'checker-' + side, {
      title: (side === 'left' ? 'Left' : 'Right') + ' Decoder Inspector',
      query: { kind: 'checker-' + side },
      snapshotTitle: (snapshot: unknown) => {
        const kind = (snapshot as { inspection?: { kind?: unknown } }).inspection?.kind;
        return kind === 'pixels' ? 'Pixels' : 'Checker';
      },
    },
  ]),
);

export const variants: Record<'controls' | 'checker' | 'mirror-link' | 'checker-left' | 'checker-right' | 'original' | 'position' | 'connector', Variant> = {
  controls: {
    title: 'Mirror Link · Scan and Pixels',
    page: mirrorLinkPage,
    query: { drawer: '470' },
    children: decoderChildren,
  },
  checker: {
    title: 'Mirror Link · Checker',
    page: mirrorLinkPage,
    query: { drawer: '470', checker: '1' },
    children: decoderChildren,
  },
  'mirror-link': {
    title: 'FoveaCam Duo — MirrorLink',
    page: originalPage,
    query: { checker: '1' },
    children: decoderChildren,
  },
  position: {
    title: 'MirrorLink · Position pad',
    page: originalPage,
    query: { checker: '1' },
    children: decoderChildren,
  },
  'checker-left': {
    title: 'Left Checker Inspector',
    page: originalPage,
    query: { kind: 'checker-left', standaloneInspector: '1' },
    children: new Map(),
  },
  'checker-right': {
    title: 'Right Checker Inspector',
    page: originalPage,
    query: { kind: 'checker-right', standaloneInspector: '1' },
    children: new Map(),
  },
  original: { title: 'FoveaCam Duo', page: originalPage, query: {}, children: new Map() },
  connector: {
    title: 'FoveaCam Duo — Connector',
    page: '/__internal-preview/telemetry/index.html',
    query: { window: 'connector' },
    children: new Map(),
  },
};
