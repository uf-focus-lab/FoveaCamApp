import { APPS, WINDOWS, type AppMeta, type WindowClass } from '../../../../../app/lib/windows';
import type { variants } from '../../demo-variants';


const utilities = [
  ['config', 'Settings', 'config'],
  ['capture', 'Capture Preview', 'debug'],
  ['profiler', 'Profiler', 'profiler'],
  ['projection', 'Projection', 'projection'],
  ['viewer', 'Viewer', 'viewer'],
  ['debug', 'Debugger', 'debug'],
  ['telecanvas', 'TeleCanvas', 'telecanvas'],
  ['telemetry', 'Telemetry', 'telemetry'],
  ['checker-left', 'Left Checker Inspector', 'debug'],
  ['checker-right', 'Right Checker Inspector', 'debug'],
] as const satisfies readonly (readonly [string, string, WindowClass])[];

type Scene = {
  id: string;
  title: string;
  label: string;
  width: number;
  height: number;
  subtitle?: string;
  chromeTitle?: string;
  preview?: { variant: keyof typeof variants; query?: Record<string, string>; toolbar?: boolean };
  app?: AppMeta;
};

const desktopName = WINDOWS.welcome.title;

export const welcome: Scene = {
  id: 'welcome',
  title: desktopName,
  label: 'Welcome',
  preview: { variant: 'original', query: { window: 'welcome' } },
  ...WINDOWS.welcome.bounds,
};
const appScenes: Scene[] = APPS.map(app => ({
  id: app.id,
  label: app.dev ? app.title + ' (development)' : app.title,
  title: desktopName + ' — ' + app.title,
  subtitle: app.title,
  preview: app.id === 'mirror-link' ? { variant: 'mirror-link', toolbar: true }
    : { variant: 'original', query: { app: app.id }, toolbar: true },
  app,
  ...WINDOWS.app.bounds,
}));
const utilityScenes: Scene[] = utilities.map(([id, label, windowClass]) => ({
  id,
  title: desktopName + ' — ' + label,
  label,
  chromeTitle: id === 'projection' ? label : undefined,
  preview: id === 'checker-left' || id === 'checker-right' || id === 'telemetry' ? { variant: id }
    : { variant: 'original', query: { window: id }, toolbar: id === 'profiler' || id === 'viewer' },
  ...WINDOWS[windowClass].bounds,
}));
export const applications = appScenes.filter(scene => scene.app?.group === 'application');
export const calibration = appScenes.filter(scene => scene.app?.group === 'calibration');
export const utilityWindows = [
  ...appScenes.filter(scene => scene.app?.group === 'utility'),
  ...utilityScenes,
];
const scenes = new Map(
  [welcome, ...appScenes, ...utilityScenes].map(scene => [scene.id, scene]),
);

export function windowScene(id: string): Scene | undefined {
  return scenes.get(id);
}
