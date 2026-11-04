/** The user's saved material stacks ("smart materials"): a part's fills, solids, generators and bevels with their
 *  settings, kept in localStorage and applied to another part through the eyedropper's own apply path. Only settings
 *  travel: hand paint, decals and masks stay where they were made (an applied fill covers the whole target part; a
 *  generator's clip is its mask and is not saved). A fill's asset is a shelf id, so an imported (`blob:`) material
 *  needs the target project to hold the same asset. */
import type { GrabbedLayer } from './store';

export interface SavedMaterial { id: string; name: string; layers: GrabbedLayer[] }

const KEY = 'smartMaterials';

export function readSmartMaterials(): SavedMaterial[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((m): m is SavedMaterial => !!m && typeof m.name === 'string' && typeof m.id === 'string' && Array.isArray(m.layers)) : [];
  } catch { return []; }
}

export function writeSmartMaterials(list: SavedMaterial[]) {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* quota: the library keeps what it had */ }
}

export const newMaterialId = () => `sm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
