import type { InjectionKey, Ref } from 'vue';

export const demoSceneFrame: InjectionKey<{
  toolbar: Ref<HTMLElement | undefined>;
  setPinned: (pinned: boolean) => void;
  setSubtitle: (subtitle: string) => void;
  close: () => void;
}> = Symbol('demo scene frame');
