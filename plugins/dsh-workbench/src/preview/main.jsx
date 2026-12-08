import React from 'react';
import { createRoot } from 'react-dom/client';
import '../client/workbench.css';

async function mountWorkbench() {
  try {
    const { Workbench } = await import('../client/Workbench.jsx');
    await import('../client/interface.css');
    if (import.meta.env.DEV) {
      const modeResponse = await fetch('/__preview-api/mode', { cache: 'no-store' });
      if (!modeResponse.ok) throw new Error('无法确认本地预览模式，请重新启动本地网页。');
      const { shared, githubTrial, operationsTrial } = await modeResponse.json();
      if (shared) {
        document.title = 'AI一人公司 · DSH 共享数据';
        const { createSharedBridgeAdapter } = await import('./shared-bridge-adapter.mjs');
        const adapter = createSharedBridgeAdapter();
        createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview={false} />);
      } else {
        const { createFixtureAdapter } = await import('./fixture.mjs');
        const { createPersistentPreviewAdapter } = await import('./persistent-adapter.mjs');
        const fixtureAdapter = createFixtureAdapter();
        if (operationsTrial) document.title = 'AI一人公司 · 经营工作台候选';
        if (githubTrial) document.title = 'AI一人公司 · GitHub 流程试用';
        const adapter = createPersistentPreviewAdapter(fixtureAdapter, { githubTrial, operationsTrial });
        const acceptanceRequested = new URLSearchParams(window.location.search).get('dev') === 'acceptance';
        const DevelopmentAcceptancePage = acceptanceRequested ? (await import('./DevelopmentAcceptancePage.jsx')).DevelopmentAcceptancePage : undefined;
        createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview={true} developmentAcceptancePage={DevelopmentAcceptancePage} />);
      }
    } else {
      const { createFixtureAdapter } = await import('./fixture.mjs');
      const adapter = createFixtureAdapter();
      createRoot(document.getElementById('root')).render(<Workbench adapter={adapter} preview={true} />);
    }
  } catch (error) {
    const root = document.getElementById('root');
    root.textContent = error instanceof Error ? error.message : '工作台启动失败';
  }
}

// Keep preview defaulted to true for the existing local preview launcher identity check.
void mountWorkbench();
