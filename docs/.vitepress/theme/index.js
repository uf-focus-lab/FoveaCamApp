import DefaultTheme from 'vitepress/theme';
import { useData } from 'vitepress';
import { defineAsyncComponent, h } from 'vue';
import DownloadList from '../components/DownloadList.vue';

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    if (import.meta.env.DEV) {
      app.component('NextUiDemo', defineAsyncComponent(() => import('../components/ui-next/NextUiDemo.vue')));
      app.component('BrowserDemoWindow', defineAsyncComponent(() => import('../components/BrowserDemoWindow.vue')));
      app.component('WindowDemoGallery', defineAsyncComponent(() => import('../components/ui-next/windows/WindowDemoGallery.vue')));
    }
  },
  Layout: {
    setup() {
      const { page } = useData();
      return () => h(DefaultTheme.Layout, null, {
        'doc-after': () => page.value.relativePath === 'downloads.md' ? h(DownloadList) : null,
      });
    },
  },
};
