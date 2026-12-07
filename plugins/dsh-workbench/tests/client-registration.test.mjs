import { describe, expect, it } from 'vitest';
import React from 'react';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('built DSH client registrations', () => {
  it('registers the main keyed panel and matching sidebar item through the ModuleLoader factory', async () => {
    const bundle = fs.readFileSync(path.join(root, 'dist/client.bundle.js'), 'utf8');
    let moduleDefinition;
    const styles = [];
    const window = { addEventListener() {}, __ModuleLoader__: { load(definition) { moduleDefinition = definition; } } };
    const document = {
      createElement() { return { dataset: {}, remove() {} }; },
      addEventListener() {},
      head: { append(style) { styles.push(style); } },
    };
    vm.runInNewContext(bundle, { window, document, setInterval() {}, setTimeout() {} });
    expect(moduleDefinition.id).toBe('@local/dsh-workbench');
    const plugin = moduleDefinition.factory((name) => {
      if (name === 'react') return React;
      throw new Error(`unexpected module: ${name}`);
    });
    const registered = [];
    const scope = {
      get: () => undefined,
      remote: { workbench: {} },
      locale: { bind: () => key => key },
      slots: {
        inject(name, callback) {
          const current = this.current;
          this.current = name;
          callback();
          this.current = current;
        },
        register(options, component) {
          registered.push({ slot: this.current, options, component });
          return () => {};
        },
      },
    };
    const ctx = {
      remote: { async $mount() { return async () => {}; } },
      inject(_dependencies, callback) {
        callback(scope);
        return { async dispose() {} };
      },
      effect() {},
    };

    await plugin.apply(ctx);
    expect(styles).toHaveLength(1);
    expect(styles[0].textContent).toContain('.ceo-controlled-patrol');
    const main = registered.find(({ slot }) => slot === 'main');
    const sidebar = registered.find(({ slot }) => slot === 'sidebar.panellist');
    expect(main.options).toMatchObject({ name: 'main', key: 'dsh-workbench' });
    expect(main.options).not.toHaveProperty('id');
    const picker = {};
    const renderFactorySlot = (name, props) => {
      expect(name).toBe('workspace.picker');
      expect(props).toEqual({ open: true });
      return picker;
    };
    const connected = main.component({ renderFactorySlot }).props.children(() => {});
    expect(connected.type(connected.props).props.adapter.renderDshWorkspacePicker({ open: true })).toBe(picker);
    expect(sidebar.options).toMatchObject({ name: 'sidebar.panellist', id: 'dsh-workbench', label: 'AI一人公司' });
    expect(sidebar.component({}).props).toMatchObject({ 'aria-hidden': true });
    expect(sidebar.component({}).props).not.toHaveProperty('aria-label');
  });
});
