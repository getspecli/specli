// BPMN 2.0 viewer/editor (bpmn-js). Runs entirely in the browser. The XML file stays the
// source of truth: edits made on the canvas are exported back to the text editor.
import 'bpmn-js/dist/assets/diagram-js.css';
import 'bpmn-js/dist/assets/bpmn-js.css';
import 'bpmn-js/dist/assets/bpmn-font/css/bpmn.css';

type Canvas = { zoom(v: 'fit-viewport', center?: 'auto'): void };
interface BpmnInstance {
  importXML(xml: string): Promise<{ warnings: unknown[] }>;
  saveXML(o: { format: boolean }): Promise<{ xml?: string }>;
  get(name: 'canvas'): Canvas;
  get(name: 'eventBus'): { on(ev: string, fn: () => void): void };
  destroy(): void;
}

export interface ModelHandle {
  /** Replace the diagram; rejects with a readable message if the XML is not valid BPMN. */
  load(xml: string): Promise<void>;
  /** XML last loaded or exported, to tell our own echoes from real edits. */
  readonly xml: string;
  destroy(): void;
}

// The palette is a single row along the top. Drag the grip to move it out of the way.
function makePaletteDraggable(box: HTMLElement) {
  const palette = box.querySelector<HTMLElement>('.djs-palette');
  if (!palette || palette.querySelector('.bpmn-grip')) return;
  const grip = document.createElement('div');
  grip.className = 'bpmn-grip';
  grip.title = 'Drag to move the toolbar';
  palette.prepend(grip);
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const b = box.getBoundingClientRect();
    const p = palette.getBoundingClientRect();
    const dx = e.clientX - p.left, dy = e.clientY - p.top;
    const move = (m: PointerEvent) => {
      const w = palette.offsetWidth, h = palette.offsetHeight;
      const left = Math.min(Math.max(m.clientX - dx - b.left, 0), Math.max(b.width - w, 0));
      const top = Math.min(Math.max(m.clientY - dy - b.top, 0), Math.max(b.height - h, 0));
      palette.style.left = left + 'px';
      palette.style.top = top + 'px';
    };
    const up = () => { grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
}

export async function mountBpmn(
  el: HTMLElement, xml: string, opts: { readonly: boolean; onChange: (xml: string) => void },
): Promise<ModelHandle> {
  const mod = opts.readonly ? await import('bpmn-js/lib/NavigatedViewer') : await import('bpmn-js/lib/Modeler');
  const Ctor = mod.default as unknown as new (o: { container: HTMLElement }) => BpmnInstance;
  const bpmn = new Ctor({ container: el });
  let current = xml;
  let timer: number | undefined;
  let importing = false;

  const handle: ModelHandle = {
    get xml() { return current; },
    async load(next) {
      importing = true;
      try {
        await bpmn.importXML(next);
        current = next;
        bpmn.get('canvas').zoom('fit-viewport', 'auto');
      } catch (e) {
        throw new Error(e instanceof Error ? e.message : String(e));
      } finally {
        importing = false;
      }
    },
    destroy() { window.clearTimeout(timer); bpmn.destroy(); },
  };

  if (!opts.readonly) {
    bpmn.get('eventBus').on('commandStack.changed', () => {
      if (importing) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(async () => {
        const { xml: out } = await bpmn.saveXML({ format: true });
        if (out === undefined || out === current) return;
        current = out;
        opts.onChange(out);
      }, 250);
    });
  }
  await handle.load(xml);
  if (!opts.readonly) makePaletteDraggable(el);
  return handle;
}
