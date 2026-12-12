import type { VgpVisibilityMode } from '../virtual-gamepad/vgp-model.ts';
import type { ControllerSettingsHost } from './model.ts';
import { createDomEl } from './viz.ts';

export interface ControllerSettingsVgpBridge {
  readonly getVisibilityMode: () => VgpVisibilityMode;
  readonly setVisibilityMode: (mode: VgpVisibilityMode) => void;
  readonly openDesignMode: () => void;
}
export interface ControllerSettingsPanelHost extends ControllerSettingsHost {
  readonly vgp?: ControllerSettingsVgpBridge | undefined;
}

export function buildVgpSection(
  doc: Document,
  parent: HTMLElement,
  vgp: ControllerSettingsVgpBridge | undefined,
  onBeforeOpenDesignMode: () => void,
): void {
  if (!vgp) return;
  const current = vgp.getVisibilityMode();
  const select = createDomEl(doc, 'select', {
    className: 'cs-slot-select',
    onChange: () => {
      const v = select.value;
      if (v === 'auto' || v === 'show' || v === 'hide') vgp.setVisibilityMode(v);
    },
  });
  select.setAttribute('aria-label', 'Touch Controls Visibility');
  for (const value of ['auto', 'show', 'hide'] as const) {
    const optEl = createDomEl(doc, 'option', { value }, value[0]!.toUpperCase() + value.slice(1));
    optEl.selected = value === current;
    select.appendChild(optEl);
  }
  select.value = current;
  const btn = createDomEl(
    doc,
    'button',
    { type: 'button', className: 'cs-quick-btn', onClick: () => void [onBeforeOpenDesignMode(), vgp.openDesignMode()] },
    'Customize Touch Controls',
  );
  parent.append(
    createDomEl(doc, 'div', { className: 'cs-sep' }),
    createDomEl(doc, 'div', { className: 'cs-section-label' }, 'Touch Controls'),
    createDomEl(doc, 'div', { className: 'cs-vgp-row' }, createDomEl(doc, 'span', null, 'Visibility'), select),
    createDomEl(doc, 'div', { className: 'cs-vgp-row' }, createDomEl(doc, 'span', null), btn),
  );
}
