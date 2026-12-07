// DMN 1.x viewer/editor (dmn-js): decision requirements diagram, decision tables, literal expressions.
// Like BPMN, the XML file stays the source of truth: edits are exported back to the text editor.
import 'dmn-js/dist/assets/diagram-js.css';
import 'dmn-js/dist/assets/dmn-js-shared.css';
import 'dmn-js/dist/assets/dmn-js-drd.css';
import 'dmn-js/dist/assets/dmn-js-decision-table.css';
import 'dmn-js/dist/assets/dmn-js-decision-table-controls.css';
import 'dmn-js/dist/assets/dmn-js-literal-expression.css';
import 'dmn-js/dist/assets/dmn-js-boxed-expression.css';
import 'dmn-js/dist/assets/dmn-js-boxed-expression-controls.css';
import 'dmn-js/dist/assets/dmn-font/css/dmn.css';
import type { ModelHandle } from './bpmn';

interface View { id?: string; type: string; element: { id?: string; name?: string } }
interface DmnInstance {
  importXML(xml: string): Promise<{ warnings: unknown[] }>;
  saveXML(o: { format: boolean }): Promise<{ xml?: string }>;
  getViews(): View[];
  getActiveView(): View | undefined;
  getActiveViewer(): { get(n: string, strict?: boolean): unknown } | undefined;
  open(v: View): Promise<unknown>;
  on(ev: string, fn: (e: { viewer?: { on(ev: string, fn: () => void): void } }) => void): void;
  destroy(): void;
}

const viewLabel = (v: View) => (v.type === 'drd' ? 'Diagram' : v.element.name || v.element.id || v.type);

export async function mountDmn(
  el: HTMLElement, xml: string, opts: { readonly: boolean; onChange: (xml: string) => void },
): Promise<ModelHandle> {
  const mod = opts.readonly ? await import('dmn-js/lib/NavigatedViewer') : await import('dmn-js/lib/Modeler');
  const Ctor = mod.default as unknown as new (o: { container: HTMLElement }) => DmnInstance;

  const tabs = document.createElement('div');
  tabs.className = 'dmn-tabs';
  const host = document.createElement('div');
  host.className = 'dmn-host';
  el.append(tabs, host);
  const dmn = new Ctor({ container: host });

  let current = xml;
  let timer: number | undefined;
  let importing = false;

  const drawTabs = () => {
    const active = dmn.getActiveView();
    tabs.replaceChildren(...dmn.getViews().map((v) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = viewLabel(v);
      b.className = v === active ? 'on' : '';
      b.onclick = () => void dmn.open(v);
      return b;
    }));
    tabs.hidden = dmn.getViews().length < 2;
  };
  dmn.on('views.changed', drawTabs);

  if (!opts.readonly) {
    const changed = () => {
      if (importing) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(async () => {
        const { xml: out } = await dmn.saveXML({ format: true });
        if (out === undefined || out === current) return;
        current = out;
        opts.onChange(out);
      }, 250);
    };
    dmn.on('viewer.created', ({ viewer }) => {
      viewer?.on('commandStack.changed', changed);
      viewer?.on('elements.changed', changed);
    });
  }

  const handle: ModelHandle = {
    get xml() { return current; },
    async load(next) {
      importing = true;
      try {
        await dmn.importXML(next);
        current = next;
        try { (dmn.getActiveViewer()?.get('canvas', false) as { zoom(v: string, c?: string): void } | undefined)?.zoom('fit-viewport', 'auto'); } catch { /* no canvas in table views */ }
        drawTabs();
      } catch (e) {
        throw new Error(e instanceof Error ? e.message : String(e));
      } finally {
        window.setTimeout(() => { importing = false; }, 0);
      }
    },
    destroy() { window.clearTimeout(timer); dmn.destroy(); },
  };
  await handle.load(xml);
  return handle;
}
