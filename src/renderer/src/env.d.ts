import type { WorkbenchApi } from '../../preload';

declare global {
  interface Window {
    aiwb: WorkbenchApi;
  }
}

export {};
