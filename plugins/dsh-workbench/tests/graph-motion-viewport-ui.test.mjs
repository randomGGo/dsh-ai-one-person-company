import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { expect, it } from 'vitest';

it('limits dense canvas animation while preserving geometry, keyboard activation and pointer movement', async () => {
  const bundle = (await build({
    stdin: { resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)), loader: 'jsx', contents: `
      import React, { useMemo, useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { GraphCanvas } from './GraphCanvas.jsx';
      const agent = { id: 'fixture-agent', name: '合成 Agent' };
      const groups = [{ agent, cards: Array.from({ length: 100 }, (_, index) => ({
        card: { id: 'card-' + index, title: '合成卡片 ' + index, metrics: [] },
        handoff: { execution: { status: index === 70 ? 'running' : 'completed' } },
      })) }];
      function Fixture() {
        const [visible, setVisible] = useState(true);
        const [selectedId, setSelectedId] = useState('');
        const [openedCardVersion, setOpenedCardVersion] = useState('');
        const [dense, setDense] = useState(true);
        const [edited, setEdited] = useState(false);
        const overviewRef = useRef(null);
        const shownGroups = useMemo(() => {
          const current = dense ? groups : [{ ...groups[0], cards: groups[0].cards.slice(0, 28) }];
          if (!edited) return current;
          const refreshed = structuredClone(current);
          refreshed[0].cards[0].card.description = '单卡刷新后的说明';
          refreshed[0].cards[0].handoff.execution.status = 'failed';
          refreshed[0].cards.at(-1).card.revisionMarker = 'refreshed card';
          return refreshed;
        }, [dense, edited]);
        return <><button onClick={() => setVisible(old => !old)}>切换画布</button>
          <button onClick={() => setDense(false)}>小规模画布</button><output id="selected">{selectedId}</output><output hidden id="opened-card-version">{openedCardVersion}</output>
          <button onClick={() => setEdited(true)}>模拟单卡刷新</button>
          <div hidden={!visible}><GraphCanvas groups={shownGroups} selectedId={selectedId} overviewRef={overviewRef} visible={visible}
            onSelectCard={(card, trigger) => {
              setSelectedId(card.id);
              setOpenedCardVersion(trigger?.matches('.graph-card-select') ? [edited ? 'current callback' : 'original callback', card.revisionMarker].join(':') : 'missing trigger');
            }} executionStatus={status => status} formatDate={() => ''} /></div></>;
      }
      createRoot(document.getElementById('app')).render(<Fixture />);
    ` }, define: { 'process.env.NODE_ENV': '"test"' }, bundle: true, platform: 'browser', loader: { '.css': 'text' }, write: false,
  })).outputFiles[0].text;
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 820 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(6000);
    await page.clock.install();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) => route.request().isNavigationRequest()
      ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><div class="workbench" id="app"></div>' }) : route.abort());
    const mount = async () => {
      await page.addStyleTag({ content: readFileSync(new URL('../src/client/workbench.css', import.meta.url), 'utf8')
        + '\n.workbench .graph-stage { height: 560px; flex: none; }' });
      await page.addScriptTag({ content: bundle });
    };
    await page.goto('https://graph-motion-fixture.invalid/');
    await mount();

    const stage = page.getByRole('application');
    const cards = stage.locator('[data-graph-node-type="card"]');
    const batches = stage.locator('.graph-card-batch');
    const edges = stage.locator('.graph-edge-base');
    const animations = stage.locator('.graph-edge-flow animate');
    const edgePaths = () => edges.evaluateAll((paths) => paths.map((edge) => edge.getAttribute('d')));
    await expect.poll(() => cards.count()).toBe(100);
    await expect.poll(() => batches.count()).toBe(5);
    expect(await cards.evaluateAll((nodes) => nodes.map((node) => node.dataset.graphNodeId)))
      .toEqual(Array.from({ length: 100 }, (_, index) => `card:card-${index}`));
    await expect.poll(() => edges.count()).toBe(102);
    await expect.poll(() => stage.locator('.graph-edges').evaluate((svg) => Number(svg.getAttribute('width')))).toBeGreaterThan(960);
    const originalPaths = await edgePaths();
    const distant = cards.nth(70);
    const cardContent = (card) => card.locator('.graph-card-select');
    const contentVisible = (card) => cardContent(card).evaluate((button) => button.checkVisibility({ contentVisibilityAuto: true }));
    const transitions = (card) => card.evaluate((node) => getComputedStyle(node).transitionProperty.split(', '));
    await expect.poll(() => contentVisible(distant)).toBe(false);
    expect(await transitions(distant)).toEqual(['border-color', 'opacity']);
    await cardContent(distant).evaluate((button) => button.focus({ preventScroll: true }));
    expect(await cardContent(distant).evaluate((button) => button === document.activeElement)).toBe(true);
    await expect.poll(() => contentVisible(distant)).toBe(true);
    expect(await transitions(distant)).toContain('box-shadow');
    await page.keyboard.press('Tab');
    expect(await distant.locator('.graph-drag-handle').evaluate((button) => button === document.activeElement)).toBe(true);
    await page.getByRole('button', { name: '切换画布' }).focus();
    await stage.evaluate((node) => node.scrollTo(0, 0));
    await expect.poll(() => transitions(distant)).toEqual(['border-color', 'opacity']);
    const glowAnimation = (card) => card.locator('.graph-node-glow rect').evaluate((rect) => getComputedStyle(rect).animationName);
    expect(await glowAnimation(distant)).toBe('none');
    await expect.poll(() => animations.count()).toBeGreaterThan(0);
    expect(await animations.count()).toBeLessThan(42);
    const beforePan = await cards.evaluateAll((items) => items
      .filter((item) => item.hasAttribute('data-graph-motion-outside')).map((item) => item.dataset.graphNodeId));

    const box = await stage.boundingBox();
    await page.mouse.move(box.x + 24, box.y + 510);
    await page.mouse.down();
    await page.mouse.move(box.x + 24, box.y + 120, { steps: 6 });
    await page.mouse.up();
    const newlyVisibleCard = () => stage.evaluate((element, previouslyOutside) => {
      const stageBounds = element.getBoundingClientRect();
      return [...element.querySelectorAll('[data-graph-node-type="card"]:not([data-graph-motion-outside])')].find((card) => {
        const handle = card.querySelector('.graph-drag-handle').getBoundingClientRect();
        return previouslyOutside.includes(card.dataset.graphNodeId) && handle.top >= stageBounds.top
          && handle.bottom <= stageBounds.bottom && handle.left >= stageBounds.left && handle.right <= stageBounds.right;
      })?.dataset.graphNodeId ?? null;
    }, beforePan);
    await expect.poll(newlyVisibleCard).not.toBeNull();
    const targetId = await newlyVisibleCard();
    const target = stage.locator(`[data-graph-node-id="${targetId}"]`);
    expect(await contentVisible(target)).toBe(true);
    expect(await transitions(target)).toContain('box-shadow');
    expect(await glowAnimation(target)).toBe('graph-node-flow');
    expect(await target.evaluate((node) => getComputedStyle(node).animationName)).toBe('none');
    expect(await edgePaths()).toEqual(originalPaths);
    expect(await animations.count()).toBeLessThan(42);

    const button = target.locator('.graph-card-select');
    await button.focus();
    await button.press('Enter');
    expect(await page.locator('#selected').textContent()).toBe(targetId.slice(5));
    await page.keyboard.press('Escape');
    const worldPosition = () => target.evaluate((card) => ({
      x: Number.parseFloat(card.style.left) + Number.parseFloat(card.parentElement.style.left),
      y: Number.parseFloat(card.style.top) + Number.parseFloat(card.parentElement.style.top),
    }));
    const positionBeforeDrag = await worldPosition();
    const handle = await target.locator('.graph-drag-handle').boundingBox();
    const endX = handle.x + handle.width / 2 + (handle.x < box.x + box.width / 2 ? 180 : -180);
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(endX, handle.y + handle.height / 2 + 25, { steps: 4 });
    await expect.poll(() => target.evaluate((card) => getComputedStyle(card).boxShadow)).toBe('none');
    await page.mouse.up();
    await expect.poll(edgePaths).not.toEqual(originalPaths);
    const draggedPaths = await edgePaths();
    expect(draggedPaths).toHaveLength(102);
    const draggedPosition = await worldPosition();
    expect(Math.abs(draggedPosition.x - positionBeforeDrag.x)).toBeGreaterThan(96);

    await page.getByRole('button', { name: '放大画布' }).click();
    expect(await edgePaths()).toEqual(draggedPaths);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(() => animations.count()).toBe(0);
    expect(await transitions(distant)).toEqual(['none']);
    expect(await edgePaths()).toEqual(draggedPaths);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(() => animations.count()).toBeGreaterThan(0);
    await page.getByRole('button', { name: '切换画布' }).click();
    const canvas = page.locator('.graph-stage');
    await expect.poll(() => canvas.locator('.graph-edge-flow').count()).toBe(0);
    expect(await canvas.locator('.graph-edge-base').count()).toBe(102);
    await page.getByRole('button', { name: '切换画布' }).click();
    await expect.poll(() => animations.count()).toBeGreaterThan(0);
    expect(await edgePaths()).toEqual(draggedPaths);
    expect(await cards.count()).toBe(100);

    const world = stage.locator('.graph-world');
    const transition = () => world.evaluate((node) => getComputedStyle(node).transitionProperty);
    const graphBounds = await stage.boundingBox();
    await page.mouse.move(graphBounds.x + 24, graphBounds.y + 120);
    const wheel = async (delta) => {
      const before = await world.evaluate((node) => node.style.transform);
      await page.mouse.wheel(0, delta);
      await expect.poll(transition).toBe('none');
      expect(await world.evaluate((node) => node.style.transform)).not.toBe(before);
    };
    expect(await transition()).toBe('transform');
    await wheel(-80);
    expect(await stage.locator('.graph-edges').evaluate((svg) => svg.animationsPaused())).toBe(false);
    await expect.poll(transition).toBe('transform');
    expect(await edgePaths()).toEqual(draggedPaths);

    await wheel(80);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    expect(await transition()).toBe('transform');
    await wheel(-80);
    await page.getByRole('button', { name: '切换画布' }).evaluate((button) => button.click());
    await expect.poll(() => canvas.locator('.graph-world').getAttribute('data-wheel-zoom')).toBeNull();
    await page.getByRole('button', { name: '切换画布' }).click();
    expect(await transition()).toBe('transform');
    expect(await edgePaths()).toEqual(draggedPaths);

    await page.reload();
    await mount();
    await expect.poll(() => batches.count()).toBe(5);
    await expect.poll(edgePaths).toEqual(draggedPaths);
    expect(await worldPosition()).toEqual(draggedPosition);

    await page.getByRole('button', { name: '小规模画布' }).click();
    await expect.poll(() => cards.count()).toBe(28);
    expect(await batches.count()).toBe(0);
    expect(await transitions(cards.first())).toContain('box-shadow');
    const smallPaths = await edgePaths();
    expect(smallPaths).toHaveLength(30);
    const lastBranch = stage.locator('.graph-edge-group.is-card-branch').last();
    const lastAnimation = lastBranch.locator('.graph-edge-flow');
    expect(await lastBranch.locator('.graph-edge-base').count()).toBe(1);
    await expect.poll(() => lastAnimation.count()).toBe(0);
    expect(await animations.count()).toBeGreaterThan(0);
    const panCard = cards.first();
    const cardShadow = () => panCard.evaluate((card) => getComputedStyle(card).boxShadow);
    const restingShadow = await cardShadow();
    expect(restingShadow).not.toBe('none');
    await page.mouse.move(graphBounds.x + 24, graphBounds.y + 120);
    await page.mouse.down();
    await page.mouse.move(graphBounds.x + 164, graphBounds.y + 120, { steps: 6 });
    await expect.poll(() => world.evaluate((node) => node.classList.contains('is-moving'))).toBe(true);
    const panningShadow = await panCard.evaluate(async (card) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return getComputedStyle(card).boxShadow;
    });
    expect(panningShadow).toBe(restingShadow);
    await page.mouse.up();
    expect(await cardShadow()).toBe(restingShadow);
    const smallTransform = await world.evaluate((node) => node.style.transform);
    await page.mouse.move(graphBounds.x + 24, graphBounds.y + 120);
    await page.mouse.wheel(0, 80);
    await expect.poll(() => world.evaluate((node) => node.style.transform)).not.toBe(smallTransform);
    expect(await transition()).toBe('transform');
    const lastCard = cardContent(cards.last());
    await lastCard.focus();
    await expect.poll(() => lastAnimation.count()).toBe(2);
    await lastCard.press('Enter');
    expect(await page.locator('#selected').textContent()).toBe('card-27');
    expect(await edgePaths()).toEqual(smallPaths);
    const firstPosition = await cards.first().evaluate((node) => [node.style.left, node.style.top]);
    await page.getByRole('button', { name: '模拟单卡刷新' }).click();
    await expect.poll(() => cards.first().locator('.graph-card-summary').textContent()).toBe('单卡刷新后的说明');
    expect(await cards.first().locator('.graph-task-status.is-warning').textContent()).toBe('failed');
    expect(await stage.locator('.graph-edge-group.is-card-branch.is-warning').count()).toBe(1);
    expect(await stage.locator('.graph-edge-group.is-cards-trunk.is-warning').count()).toBe(1);
    expect(await cards.first().evaluate((node) => [node.style.left, node.style.top])).toEqual(firstPosition);
    expect(await edgePaths()).toEqual(smallPaths);
    await lastCard.press('Enter');
    expect(await page.locator('#opened-card-version').textContent()).toBe('current callback:refreshed card');
    await page.getByRole('button', { name: '模拟单卡刷新' }).focus();
    const overview = page.getByRole('region', { name: 'Agent 与业务关系画布' });
    const svg = stage.locator('.graph-edges');
    const svgPaused = () => svg.evaluate((element) => element.animationsPaused());
    const cssPaused = () => stage.evaluate((element) => getComputedStyle(element, '::after').animationPlayState);
    await page.clock.fastForward(12_000);
    expect(await overview.getAttribute('data-graph-motion-paused')).not.toBeNull();
    expect(await svgPaused()).toBe(true);
    expect(await cssPaused()).toBe('paused');
    expect(await edgePaths()).toEqual(smallPaths);
    await lastCard.focus();
    expect(await svgPaused()).toBe(false);
    expect(await cssPaused()).toBe('running');
    await page.clock.fastForward(12_000);
    expect(await svgPaused()).toBe(true);
    await page.getByRole('button', { name: '切换画布' }).click();
    await expect.poll(() => stage.locator('.graph-edge-flow').count()).toBe(0);
    await page.getByRole('button', { name: '切换画布' }).click();
    expect(await svgPaused()).toBe(false);
    expect(await edgePaths()).toEqual(smallPaths);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 30_000);
