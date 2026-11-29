import { expect, it, vi } from 'vitest';
import { mountStremioFinish } from './finish.js';
import { validateWizardStep } from '../../../features/wizard/index.js';

vi.mock('./instructions.js', () => ({ mountStremioInstructions: vi.fn() }));

function element() {
  const listeners = new Map();
  return { value: '', type: 'password', disabled: false, innerHTML: '', textContent: '',
    classList: { toggle: vi.fn() }, setAttribute: vi.fn(),
    trigger: event => listeners.get(event)?.(), listen: (event, handler) => listeners.set(event, handler) };
}

function fixture() {
  const nodes = Object.fromEntries(['#stremioAddonPassword', '[data-stremio-execute]', '[data-stremio-final-status]',
    '[data-stremio-final-eye]', '[data-stremio-generate]', '[data-stremio-summary]', '[data-stremio-instructions]'].map(key => [key, element()]));
  const state = { aiometadata: { password: '' }, preferences: { posterEngine: 'default' }, connections: { accounts: {} },
    profileAddons: [], stremio: { session: { email: 'synthetic@example.invalid' }, originalAddons: [], selected: [] },
    platformNavigation: { renderButtons: vi.fn() } };
  state.validateStep = step => validateWizardStep(step, state);
  const view = { querySelector: key => nodes[key] }, root = { querySelector: () => view };
  const lifetime = { on: (target, event, handler) => target?.listen(event, handler), add: vi.fn() };
  const execute = vi.fn(async () => {}), mounted = mountStremioFinish({ root, state, lifetime, execute });
  const edit = value => { nodes['#stremioAddonPassword'].value = value; nodes['#stremioAddonPassword'].trigger('input'); };
  return { state, nodes, execute, edit, render: mounted.render,
    button: nodes['[data-stremio-execute]'], password: nodes['#stremioAddonPassword'], generate: nodes['[data-stremio-generate]'] };
}

it.each(['', '     ', '12345', ' 12345 '])('blocks invalid passwords even if a click handler is invoked directly: %j', async password => {
  const f = fixture(); f.edit(password);
  expect(f.button.disabled).toBe(true);
  await f.button.trigger('click'); expect(f.execute).not.toHaveBeenCalled();
});

it('locks password generation and execution while processing, then unlocks a failed attempt', async () => {
  const f = fixture(); f.edit('secret123');
  let release;
  f.execute.mockImplementation(() => new Promise((_resolve, reject) => { release = () => reject(new Error('No se pudo preparar')); }));
  const running = f.button.trigger('click');
  expect(f.button.disabled).toBe(true); expect(f.password.disabled).toBe(true); expect(f.generate.disabled).toBe(true);
  expect(f.button.innerHTML).toContain('fa-spinner');
  await f.button.trigger('click'); expect(f.execute).toHaveBeenCalledOnce();
  release(); await running;
  expect(f.password.disabled).toBe(false); expect(f.generate.disabled).toBe(false); expect(f.button.disabled).toBe(false);
});

it('keeps credentials locked after an uncertain save but allows checking that save again', async () => {
  const f = fixture(); f.edit('secret123');
  f.execute.mockImplementation(async () => { f.state.stremio.pendingWrite = ['synthetic']; throw new Error('Comprobar estado'); });
  await f.button.trigger('click');
  expect(f.password.disabled).toBe(true); expect(f.generate.disabled).toBe(true);
  expect(f.button.disabled).toBe(false); expect(f.button.innerHTML).toContain('Comprobar guardado anterior');
  expect(f.nodes['[data-stremio-final-status]'].textContent).toBe('Comprobar estado');
});

it.each(['demo', 'completed', 'disconnected'])('never starts from a locked %s setup despite a valid password', async mode => {
  const f = fixture();
  if (mode === 'demo') f.state.stremio.session.demo = true;
  if (mode === 'completed') f.state.stremio.completed = true;
  if (mode === 'disconnected') f.state.stremio.session = null;
  f.edit('secret123'); expect(f.button.disabled).toBe(true);
  await f.button.trigger('click'); expect(f.execute).not.toHaveBeenCalled();
});
