import type { ILSPluginUser } from '@logseq/libs/dist/LSPlugin';
import { deriveGraphKey } from '../config/local-config';

export async function checkDbGraph(sdk: ILSPluginUser): Promise<boolean> {
  return Boolean(await sdk.App.checkCurrentIsDbGraph());
}

export async function getCurrentGraphKey(sdk: ILSPluginUser): Promise<string | null> {
  const graph = await sdk.App.getCurrentGraph();
  return deriveGraphKey(graph);
}
