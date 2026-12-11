import { expect, test, type Page } from '@playwright/test';

// Any console error or warning (CSP violations, failed requests, exceptions)
// fails the test, so regressions in the security policy are caught here.
let problems: string[] = [];

test.beforeEach(async ({ page }) => {
  problems = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
});

test.afterEach(() => {
  expect(problems, 'browser console must stay clean').toEqual([]);
});

const previewText = (page: Page) => page.locator('#pv-body').evaluate((e) => (e.textContent ?? '').replace(/\s+/g, ' '));

test('lists files and renders Markdown with PlantUML and Mermaid', async ({ page }) => {
  await page.goto('/#/README.md');
  await expect(page.locator('.md h1')).toHaveText('Order Service – Design');
  await expect(page.locator('#tree a.file')).toHaveCount(17);

  // 3 PlantUML (2 embedded files + inline), 4 Mermaid blocks and 2 DOT diagrams
  const svgs = page.locator('.md .uml-page svg');
  await expect(svgs).toHaveCount(12);
  const all = (await svgs.evaluateAll((els) => els.map((e) => e.textContent ?? ''))).join(' ');
  expect(all).toContain('OrderService'); // ![](sequence.puml)
  expect(all).toContain('Order service'); // ![](archimate.puml) via !include <archimate/Archimate>
  expect(all).toContain('Alice'); // inline ```plantuml
  expect(all).toContain('Checkout'); // ```mermaid flowchart labels survive sanitizing

  await expect(page.locator('.md table tr')).toHaveCount(2);
  // links between spec files are rewritten to in-app navigation
  await expect(page.locator('.md a[href="#/api/openapi.yaml"]')).toHaveCount(1);
  await expect(page.locator('.md a.broken')).toHaveCount(0);
});

test('subfolders start collapsed and the opened file is revealed', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#tree details').first()).toBeVisible();
  expect(await page.locator('#tree details[open]').count()).toBe(0);
  await page.locator('#tree details > summary', { hasText: 'api' }).click();
  await page.locator('#tree a.file', { hasText: 'openapi.yaml' }).click();
  await expect(page.locator('#title')).toHaveText('api/openapi.yaml');
  // deep link: the folder opens by itself
  await page.goto('/?x=1#/api/openapi.yaml');
  await expect(page.locator('#tree details[open] a.file.active')).toBeVisible();
});

test('clicking a diagram opens a zoomable overlay', async ({ page }) => {
  await page.goto('/#/README.md');
  const svg = page.locator('.md .uml-page svg').first();
  await expect(svg).toBeVisible();
  await svg.click();
  const stage = page.locator('.zoom-stage');
  await expect(stage).toBeVisible();
  const before = (await stage.boundingBox())!.width;
  await page.mouse.move(400, 300);
  await page.mouse.wheel(0, -400);
  await expect.poll(async () => (await stage.boundingBox())!.width).toBeGreaterThan(before);
  // zoom resizes the vector (it stays sharp) instead of scaling a bitmap with a CSS transform
  expect(await stage.evaluate((e) => e.style.transform)).not.toContain('scale');
  expect(await stage.locator('svg').evaluate((e) => parseFloat((e as SVGElement).style.width))).toBeGreaterThan(before);
  await page.keyboard.press('Escape');
  await expect(page.locator('.zoom-overlay')).toHaveCount(0);
});

test('renders a PlantUML class diagram (Graphviz layout)', async ({ page }) => {
  await page.goto('/#/classes.puml');
  await expect.poll(() => previewText(page)).toContain('OrderLine');
  await expect(page.locator('#pv-body .uml-err')).toHaveCount(0);
});

test('reports PlantUML errors with a line number and highlights the line', async ({ page }) => {
  await page.goto('/#/sequence.puml');
  await expect(page.locator('#pv-body svg')).toBeVisible();

  // a duplicated @startuml without @enduml (unsaved edit)
  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('@startuml\n');
  await expect(page.locator('#pv-body .uml-err')).toContainText('has no @end');
  await expect(page.locator('#pv-body .uml-err')).toContainText('Line 2');
  await expect(page.locator('#pv-body .uml-bad')).toHaveCount(1);

  // a syntax error reported by the engine itself
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('@startuml\nactor A\nfoo bar baz ->\n@enduml');
  await expect(page.locator('#pv-body .uml-err')).toContainText('Line 3: syntax error near "foo bar baz ->"');
  await expect(page.locator('#pv-body .uml-bad')).toContainText('foo bar baz');
});

test('renders a Mermaid file and reports syntax errors', async ({ page }) => {
  await page.goto('/#/flow.mmd');
  await expect.poll(() => previewText(page)).toContain('Payment ok?');

  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n  ???: %%% [');
  await expect(page.locator('#pv-body .uml-err')).toBeVisible();
  await expect(page.locator('#dirty')).toBeVisible();
});

test('renders a BPMN file and syncs canvas edits to the XML', async ({ page }) => {
  await page.goto('/#/process.bpmn');
  await expect(page.locator('#pv-body .bpmn-box svg .djs-element').first()).toBeVisible();
  await expect(page.locator('#pv-body .bpmn-box')).toContainText('Start');

  // a canvas edit (rename via direct editing) ends up in the editor
  await page.locator('#pv-body .djs-element[data-element-id="StartEvent_1"]').dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Begin');
  await page.locator('#pv-body .bpmn-box .djs-container').click({ position: { x: 20, y: 300 } });
  await expect(page.locator('#dirty')).toBeVisible();
  await expect(page.locator('#editor .cm-content')).toContainText('name="Begin"');

  // invalid XML is reported
  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('<nope');
  await expect(page.locator('#pv-error')).toBeVisible();
});

test('renders Gherkin, JSON Schema and Graphviz DOT files', async ({ page }) => {
  await page.goto('/#/checkout.feature');
  await expect(page.locator('.gherkin h1')).toContainText('Checkout');
  await expect(page.locator('.gh-step', { hasText: 'a confirmation mail is sent' })).toBeVisible();
  await expect(page.locator('.gh-table td', { hasText: '9.90' })).toBeVisible();

  await page.goto('/#/user.schema.json');
  await expect(page.locator('.jsonschema h1')).toHaveText('User');
  await expect(page.locator('.js-name', { hasText: 'street' }).first()).toBeVisible(); // $ref expanded
  await expect(page.locator('.js-note', { hasText: 'recursive reference' })).toBeVisible();

  await page.goto('/#/graph.dot');
  await expect.poll(() => previewText(page)).toContain('worker');
  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('digraph { a -> ');
  await expect(page.locator('#pv-body .uml-err')).toBeVisible();
});

test('renders draw.io and Excalidraw files', async ({ page }) => {
  await page.goto('/#/architecture.drawio');
  await expect(page.locator('#pv-body .dio-page')).toHaveCount(2);
  await expect.poll(() => previewText(page)).toContain('Order API');
  await expect.poll(() => previewText(page)).toContain('order-service');

  await page.goto('/#/compressed.drawio');
  await expect.poll(() => previewText(page)).toContain('Compressed');

  await page.goto('/#/sketch.excalidraw');
  await expect.poll(() => previewText(page)).toContain('Server');
  await expect(page.locator('#pv-body .uml-page svg path').first()).toBeVisible();

  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('{ nope');
  await expect(page.locator('#pv-body .uml-err')).toBeVisible();
});

test('renders a DMN file and syncs table edits to the XML', async ({ page }) => {
  await page.goto('/#/discount.dmn');
  await expect(page.locator('#pv-body .dmn-box')).toContainText('Discount');
  await page.locator('#pv-body .dmn-tabs button', { hasText: 'Discount' }).click();
  await expect(page.locator('#pv-body .dmn-decision-table-container')).toContainText('gold');
  await page.locator('#pv-body td', { hasText: '>= 500' }).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('>= 777');
  await page.locator('#pv-body .dmn-tabs button').first().click();
  await expect(page.locator('#editor .cm-content')).toContainText('&gt;= 777');
});

// Models written by other tools carry ids, cross-file references and vendor extensions that a
// small label edit must not touch: a diagram that still looks right can break engines and links.
const foreignBpmn = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:bpmndi="http://www.omg.org/spec/BPMN/20100524/DI" xmlns:dc="http://www.omg.org/spec/DD/20100524/DC" xmlns:camunda="http://camunda.org/schema/1.0/bpmn" xmlns:zeebe="http://camunda.org/schema/zeebe/1.0" xmlns:vendor="http://example.com/vendor" id="Definitions_orders" targetNamespace="http://example.com/orders" exporter="Other Modeler" exporterVersion="9.9">
  <bpmn:process id="Process_orders" name="Orders" isExecutable="true" camunda:historyTimeToLive="P30D">
    <bpmn:startEvent id="Start_7f3a" name="Order in" vendor:trace="on" />
    <bpmn:serviceTask id="Task_check" name="Check" camunda:delegateExpression="\${checkDelegate}" camunda:asyncBefore="true">
      <bpmn:extensionElements>
        <zeebe:taskDefinition type="check-order" retries="3" />
        <vendor:note>keep me</vendor:note>
      </bpmn:extensionElements>
    </bpmn:serviceTask>
    <bpmn:callActivity id="Call_billing" name="Billing" calledElement="billing-process" camunda:calledElementBinding="deployment" />
    <bpmn:endEvent id="End_done" name="Done" />
    <bpmn:sequenceFlow id="Flow_a1" sourceRef="Start_7f3a" targetRef="Task_check" />
    <bpmn:sequenceFlow id="Flow_a2" sourceRef="Task_check" targetRef="Call_billing" />
    <bpmn:sequenceFlow id="Flow_a3" sourceRef="Call_billing" targetRef="End_done" />
  </bpmn:process>
  <bpmndi:BPMNDiagram id="Diagram_orders">
    <bpmndi:BPMNPlane id="Plane_orders" bpmnElement="Process_orders">
      <bpmndi:BPMNShape id="Shape_start" bpmnElement="Start_7f3a"><dc:Bounds x="152" y="102" width="36" height="36" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="Shape_check" bpmnElement="Task_check"><dc:Bounds x="240" y="80" width="100" height="80" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="Shape_call" bpmnElement="Call_billing"><dc:Bounds x="390" y="80" width="100" height="80" /></bpmndi:BPMNShape>
      <bpmndi:BPMNShape id="Shape_end" bpmnElement="End_done"><dc:Bounds x="542" y="102" width="36" height="36" /></bpmndi:BPMNShape>
    </bpmndi:BPMNPlane>
  </bpmndi:BPMNDiagram>
</bpmn:definitions>
`;

const foreignDmn = `<?xml version="1.0" encoding="UTF-8"?>
<definitions xmlns="https://www.omg.org/spec/DMN/20191111/MODEL/" xmlns:dmndi="https://www.omg.org/spec/DMN/20191111/DMNDI/" xmlns:dc="http://www.omg.org/spec/DMN/20180521/DC/" xmlns:camunda="http://camunda.org/schema/1.0/dmn" xmlns:vendor="http://example.com/vendor" id="Definitions_pricing" name="Pricing" namespace="http://example.com/pricing" exporter="Other Modeler" exporterVersion="9.9">
  <import id="Import_rates" name="rates" namespace="http://example.com/rates" locationURI="rates.dmn" importType="https://www.omg.org/spec/DMN/20191111/MODEL/" />
  <decision id="Decision_price" name="Price" camunda:historyTimeToLive="P7D" vendor:owner="pricing-team">
    <informationRequirement id="InfoReq_1"><requiredDecision href="rates.dmn#Decision_rate" /></informationRequirement>
    <decisionTable id="DecisionTable_price" hitPolicy="FIRST">
      <input id="Input_qty" label="Quantity" camunda:inputVariable="qty"><inputExpression id="InputExpr_qty" typeRef="integer"><text>quantity</text></inputExpression></input>
      <output id="Output_price" label="Price" name="price" typeRef="number" />
      <rule id="Rule_bulk"><inputEntry id="InEntry_bulk"><text>&gt;= 100</text></inputEntry><outputEntry id="OutEntry_bulk"><text>8</text></outputEntry></rule>
      <rule id="Rule_single"><inputEntry id="InEntry_single"><text>&lt; 100</text></inputEntry><outputEntry id="OutEntry_single"><text>10</text></outputEntry></rule>
    </decisionTable>
  </decision>
  <dmndi:DMNDI>
    <dmndi:DMNDiagram id="DMNDiagram_pricing">
      <dmndi:DMNShape id="DMNShape_price" dmnElementRef="Decision_price"><dc:Bounds height="80" width="180" x="160" y="100" /></dmndi:DMNShape>
    </dmndi:DMNDiagram>
  </dmndi:DMNDI>
</definitions>
`;

// everything that identifies or links something: ids, references and namespaced (vendor) markup
const invariants = (xml: string) => ({
  ids: [...xml.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]).sort(),
  refs: [...xml.matchAll(/\s(sourceRef|targetRef|bpmnElement|dmnElementRef|calledElement|locationURI|href|namespace|targetNamespace)="([^"]*)"/g)].map((m) => `${m[1]}=${m[2]}`).sort(),
  vendor: [...xml.matchAll(/\s((?:camunda|zeebe|vendor):[\w-]+)="([^"]*)"/g)].map((m) => `${m[1]}=${m[2]}`).sort(),
  elements: [...xml.matchAll(/<((?:zeebe|vendor):[\w-]+)/g)].map((m) => m[1]).sort(),
});

async function putFile(page: Page, path: string, content: string) {
  const r = await page.request.put('/api/file?path=' + encodeURIComponent(path), { data: { content, baseMtime: '', eol: 'lf' } });
  expect(r.ok()).toBeTruthy();
}
async function readFile(page: Page, path: string) {
  return ((await (await page.request.get('/api/file?path=' + encodeURIComponent(path))).json()) as { content: string }).content;
}

test('a label edit on a BPMN file from another tool keeps ids, references and vendor extensions', async ({ page }) => {
  await putFile(page, 'foreign.bpmn', foreignBpmn);
  await page.goto('/#/foreign.bpmn');
  await expect(page.locator('#pv-body .djs-element[data-element-id="Task_check"]')).toBeVisible();

  await page.locator('#pv-body .djs-element[data-element-id="Task_check"]').dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Check order');
  await page.locator('#pv-body .bpmn-box .djs-container').click({ position: { x: 400, y: 300 } });
  await expect(page.locator('#editor .cm-content')).toContainText('name="Check order"');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#dirty')).toBeHidden();

  const saved = await readFile(page, 'foreign.bpmn');
  expect(saved).toContain('name="Check order"');
  const before = invariants(foreignBpmn);
  expect(before.vendor.length).toBeGreaterThan(0);
  expect(before.refs.length).toBeGreaterThan(0);
  expect(invariants(saved)).toEqual(before);
});

test('a label edit on a DMN file from another tool keeps ids, cross-file references and vendor extensions', async ({ page }) => {
  await putFile(page, 'foreign.dmn', foreignDmn);
  await page.goto('/#/foreign.dmn');
  await expect(page.locator('#pv-body .dmn-box')).toContainText('Price');
  await page.locator('#pv-body .dmn-tabs button', { hasText: 'Price' }).click();
  await expect(page.locator('#pv-body .dmn-decision-table-container')).toContainText('Quantity');

  await page.locator('#pv-body td', { hasText: '>= 100' }).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('>= 250');
  await page.locator('#pv-body .dmn-tabs button').first().click();
  await expect(page.locator('#editor .cm-content')).toContainText('&gt;= 250');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#dirty')).toBeHidden();

  const saved = await readFile(page, 'foreign.dmn');
  expect(saved).toContain('&gt;= 250');
  const before = invariants(foreignDmn);
  expect(before.vendor.length).toBeGreaterThan(0);
  expect(before.refs.length).toBeGreaterThan(0);
  expect(invariants(saved)).toEqual(before);
});

test('a PlantUML diagram wider than 8192px still renders', async ({ page }) => {
  const n = 100;
  const parts = Array.from({ length: n }, (_, i) => `participant "Service number ${i}" as s${i}`).join('\n');
  const calls = Array.from({ length: n - 1 }, (_, i) => `s${i} -> s${i + 1}: call`).join('\n');
  await putFile(page, 'wide.puml', `@startuml\n${parts}\n${calls}\n@enduml\n`);
  await page.goto('/#/wide.puml');
  const svg = page.locator('#pv-body .uml-page svg');
  await expect(svg).toBeVisible();
  await expect(page.locator('#pv-error')).toBeHidden();
  expect(await svg.evaluate((e) => parseFloat(e.getAttribute('width') ?? '0'))).toBeGreaterThan(8192);
});

test('renders AsyncAPI (v3) with channels, operations and schemas', async ({ page }) => {
  await page.goto('/#/asyncapi.yaml');
  await expect(page.locator('.async h1')).toHaveText('Order Events');
  await expect(page.locator('.async-ch code', { hasText: 'orders/{region}/placed' })).toBeVisible();
  await expect(page.locator('.async-act', { hasText: 'SEND' })).toBeVisible();
  await expect(page.locator('.async-act', { hasText: 'RECEIVE' })).toBeVisible();
  // $ref'd message payload resolved down to nested fields
  await expect(page.locator('.async-schema td code', { hasText: 'quantity' }).first()).toBeVisible();
  await expect(page.locator('#pv-error')).toBeHidden();
});

test('renders OpenAPI with Swagger UI (view only) and reports YAML errors', async ({ page }) => {
  await page.goto('/#/api/openapi.yaml');
  await expect(page.locator('.swagger-ui .info .title')).toContainText('Order Service');
  await expect(page.locator('.swagger-ui .opblock')).toHaveCount(1);
  await expect(page.locator('.try-out__btn')).toHaveCount(0);

  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n  bad: x: y');
  await expect(page.locator('#pv-error')).toContainText('Parse error');
});

test('searches text and jumps to the matching line', async ({ page }) => {
  await page.goto('/#/sequence.puml');
  await expect.poll(() => previewText(page)).toContain('OrderService');

  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.locator('#filter')).toBeFocused();
  await page.locator('#filter').fill('immutable');
  const hit = page.locator('#tree a.hit').first();
  await expect(hit).toContainText('Orders are immutable after payment');
  await expect(page.locator('#tree mark').first()).toHaveText('immutable');

  await hit.click();
  await expect(page.locator('#title')).toHaveText('README.md');
  await expect(page.locator('.cm-activeLine')).toContainText('Orders are immutable after payment');

  // results never show stale hits from an earlier query
  await page.locator('#filter').fill('flowchart');
  await expect(page.locator('#tree a.hit .tx').first()).toContainText('flowchart');
  await expect(page.locator('#tree a.hit .tx', { hasText: 'immutable' })).toHaveCount(0);
});

test('creates a file, saves it and survives a reload', async ({ page, request }) => {
  await page.goto('/');
  await page.locator('#new').click();
  await page.locator('#new-types button', { hasText: 'Markdown' }).click();
  await page.locator('#new-dir').fill('notes');
  await page.locator('#new-name').fill('e2e-created');
  await expect(page.locator('#new-path')).toHaveText('notes/e2e-created.md');
  await page.locator('#new-create').click();
  await expect(page.locator('#title')).toHaveText('notes/e2e-created.md');

  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('Saved by the e2e test');
  await expect(page.locator('#dirty')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('#dirty')).toBeHidden();

  const r = await request.get('/api/file?path=notes/e2e-created.md');
  expect((await r.json()).content).toContain('Saved by the e2e test');

  await page.reload();
  await expect(page.locator('.md')).toContainText('Saved by the e2e test');
});

test('opens files at the top and restores the position when returning', async ({ page }) => {
  await page.goto('/#/README.md');
  await expect(page.locator('.md .uml-page svg')).toHaveCount(12);
  const pv = page.locator('#preview');
  await pv.evaluate((e) => { e.scrollTop = 400; });
  await expect.poll(() => pv.evaluate((e) => e.scrollTop)).toBeGreaterThan(300);
  const left = await pv.evaluate((e) => e.scrollTop);

  await page.locator('#tree a.file', { hasText: 'roles.csv' }).click();
  await expect(page.locator('#title')).toHaveText('roles.csv');
  await expect.poll(() => pv.evaluate((e) => e.scrollTop)).toBe(0);

  await page.locator('#tree a.file', { hasText: 'README.md' }).click();
  await expect(page.locator('.md .uml-page svg')).toHaveCount(12);
  await expect.poll(() => pv.evaluate((e, l) => Math.abs(e.scrollTop - l), left)).toBeLessThan(5);
});

test('renders front matter and csv as tables', async ({ page }) => {
  await page.goto('/#/frontmatter.md');
  await expect(page.locator('.md h1')).toHaveText('Roles');
  await expect(page.locator('.md table.frontmatter tr')).toHaveCount(3);
  await expect(page.locator('.md table.frontmatter')).toContainText('auth, rbac');
  await page.goto('/#/roles.csv');
  await expect(page.locator('.md.csv tbody tr')).toHaveCount(2);
  await expect(page.locator('.md.csv')).toContainText('Read-only, no export');
});

test('opens the git changes dialog from the footer', async ({ page, request }) => {
  const g = await (await request.get('/api/git')).json();
  test.skip(!g.repo, 'git is not installed');
  await page.goto('/');
  const row = page.locator('#foot .git-row');
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator('#git-dlg')).toBeVisible();
  await expect(page.locator('#git-commit')).toBeDisabled(); // no message yet
  await page.keyboard.press('Escape');
  await expect(page.locator('#git-dlg')).toBeHidden();
});

// Synthetic drag events: Playwright cannot drive native HTML5 drag and drop.
async function drop(page: Page, selector: string, setup: (dt: DataTransfer) => void) {
  const dt = await page.evaluateHandle((src) => {
    const d = new DataTransfer();
    new Function('dt', src)(d);
    return d;
  }, `(${setup.toString()})(dt)`);
  await page.dispatchEvent(selector, 'dragover', { dataTransfer: dt });
  await page.dispatchEvent(selector, 'drop', { dataTransfer: dt });
}

test('drag and drop moves a file into a folder and back to the root', async ({ page }) => {
  await page.goto('/');
  await drop(page, '#tree details[data-dir="api"] > summary', (dt) => dt.setData('application/x-specli-path', 'roles.csv'));
  await expect(page.locator('#tree a.file[data-path="api/roles.csv"]')).toHaveCount(1);
  await expect(page.locator('#tree a.file[data-path="roles.csv"]')).toHaveCount(0);
  await drop(page, '#tree', (dt) => dt.setData('application/x-specli-path', 'api/roles.csv'));
  await expect(page.locator('#tree a.file[data-path="roles.csv"]')).toHaveCount(1);
});

test('context menu duplicates, copies/pastes and deletes a file', async ({ page }) => {
  await page.goto('/');
  const file = (p: string) => page.locator(`#tree a.file[data-path="${p}"]`);
  await file('flow.mmd').click({ button: 'right' });
  await page.getByRole('button', { name: 'Duplicate' }).click();
  await expect(file('flow copy.mmd')).toHaveCount(1);
  await file('flow.mmd').click({ button: 'right' });
  await page.getByRole('button', { name: 'Copy' }).click();
  await page.locator('#tree details > summary', { hasText: 'api' }).click({ button: 'right' });
  await page.getByRole('button', { name: /^Paste/ }).click();
  await expect(file('api/flow.mmd')).toHaveCount(1);
  await file('flow copy.mmd').click({ button: 'right' });
  await page.getByRole('button', { name: /^Rename/ }).click();
  await page.locator('#file-name').fill('flow2.mmd');
  await page.locator('#file-ok').click();
  await expect(file('flow2.mmd')).toHaveCount(1);
  await expect(file('flow copy.mmd')).toHaveCount(0);
  for (const p of ['flow2.mmd', 'api/flow.mmd']) {
    await file(p).click({ button: 'right' });
    await page.getByRole('button', { name: /^Delete/ }).click();
    await expect(page.locator('#file-name')).toBeHidden();
    await page.locator('#file-ok').click();
    await expect(file(p)).toHaveCount(0);
  }
});

test('context menu on a folder creates a file or a folder', async ({ page }) => {
  await page.goto('/');
  await page.locator('#tree details > summary', { hasText: 'api' }).click({ button: 'right' });
  await page.getByRole('button', { name: 'New file…' }).click();
  await expect(page.locator('#new-dir')).toHaveValue('api');
  await page.locator('#new-dlg').getByRole('button', { name: 'Cancel' }).click();
  await page.dispatchEvent('#tree', 'contextmenu', { clientX: 100, clientY: 100 });
  await page.getByRole('button', { name: 'New folder…' }).click();
  await page.locator('#file-name').fill('notes');
  await page.locator('#file-ok').click();
  await expect(page.locator('#new-dir')).toHaveValue('notes');
  await page.locator('#new-dlg').getByRole('button', { name: 'Cancel' }).click();
});

test('shows spec status and lint issues, and filters by status', async ({ page }) => {
  const path = 'lintcheck.md';
  const content = '---\nstatus: draft\n---\n# Lint check\n\n## Empty\n\n## Next\nTODO fill in [x](nope.md)\n';
  await page.request.put('/api/file?path=' + path, { data: { content, baseMtime: '', eol: 'lf' } });
  await page.goto('/#/' + path);
  const link = page.locator(`#tree a.file[data-path="${path}"]`);
  await expect(link.locator('.status-draft')).toHaveText('draft');
  await expect(link.locator('.lint-n')).toHaveText('3');
  await expect(page.locator('#lint')).toHaveText('⚠ 3');
  await page.locator('#lint').click();
  await expect(page.locator('#lint-panel button')).toHaveCount(3);
  await page.locator('#filter').fill('status:draft');
  await expect(link).toHaveCount(1);
  await expect(page.locator('#tree a.file')).not.toHaveCount(9);
  await page.locator('#filter').fill('status:approved');
  await expect(link).toHaveCount(0);
  await expect(page.locator('.cm-lint-line')).toHaveCount(2);
  await page.request.post('/api/delete', { data: { path } });
});

test('the sidebar can be resized', async ({ page }) => {
  await page.goto('/');
  const sidebar = page.locator('#sidebar');
  const before = (await sidebar.boundingBox())!.width;
  const box = (await page.locator('#resizer').boundingBox())!;
  await page.mouse.move(box.x + 3, box.y + 100);
  await page.mouse.down();
  await page.mouse.move(box.x + 163, box.y + 100, { steps: 4 });
  await page.mouse.up();
  expect((await sidebar.boundingBox())!.width).toBeGreaterThan(before + 100);
  await page.reload();
  expect((await sidebar.boundingBox())!.width).toBeGreaterThan(before + 100);
  await page.locator('#resizer').dblclick();
  expect((await sidebar.boundingBox())!.width).toBeCloseTo(before, 0);
});

// Adds a file, so keep it last: other tests count the example files.
test('moving a file updates the links that point to it', async ({ page, request }) => {
  const put = (path: string, content: string) =>
    request.put('/api/file?path=' + path, { data: { content, baseMtime: '', eol: 'lf' } });
  await put('linksrc.md', '# Source\n\nSee [target](linktarget.md#a).\n');
  await put('linktarget.md', '# Target\n');
  await page.goto('/');
  await drop(page, '#tree details[data-dir="api"] > summary', (dt) => dt.setData('application/x-specli-path', 'linktarget.md'));
  await expect(page.locator('#banner')).toContainText('Updated the links in 1 file');
  expect((await (await request.get('/api/file?path=linksrc.md')).json()).content).toContain('(api/linktarget.md#a)');
  await request.post('/api/delete', { data: { path: 'linksrc.md' } });
  await request.post('/api/delete', { data: { path: 'api/linktarget.md' } });
});

test('dropping a file from the desktop adds it to the specs', async ({ page }) => {
  await page.goto('/');
  await drop(page, '#tree', (dt) => dt.items.add(new File(['# Dropped\n'], 'dropped.md', { type: 'text/markdown' })));
  await expect(page.locator('#tree a.file[data-path="dropped.md"]')).toHaveCount(1);
  await expect(page.locator('#title')).toHaveText('dropped.md');
});

test('settings form: an alias gives a status the colour of a built-in one', async ({ page }) => {
  const path = 'aliascheck.md';
  await page.request.put('/api/file?path=' + path, { data: { content: '---\nstatus: freigegeben\n---\n# Alias\nok\n', baseMtime: '', eol: 'lf' } });
  await page.goto('/#/' + path);
  const chip = page.locator(`#tree a.file[data-path="${path}"] .status`);
  await expect(chip).toHaveText('freigegeben');
  await expect(chip).not.toHaveClass(/status-approved/);

  await page.locator('#settings').click();
  const dlg = page.locator('#set-dlg');
  await expect(dlg.locator('.sd-row')).toHaveCount(5);
  await dlg.locator('.sd-row').nth(2).locator('input').fill('Freigegeben');
  await dlg.locator('.sd-row').nth(2).locator('input').press('Enter');
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(dlg.locator('.gd-ok')).toHaveText('Saved.');
  await expect(chip).toHaveClass(/status-approved/);

  await dlg.locator('.sd-row').nth(2).locator('.tag button').click();
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(chip).not.toHaveClass(/status-approved/);
  await dlg.getByRole('button', { name: 'Close' }).click();
  await page.request.post('/api/delete', { data: { path } });
});

test('settings: opt-in PlantUML tidy layout changes the layout and keeps error line numbers', async ({ page }) => {
  const nodes = ['a', 'b', 'c', 'd'].map((n) => `component ${n}`).join('\n');
  await putFile(page, 'tidy-ok.puml', `@startuml\n${nodes}\na --> b\na --> c\nb --> d\nc --> d\n@enduml\n`);
  await putFile(page, 'tidy-bad.puml', '@startuml\ncomponent a\ncomponent b\na -[hidden]right-> b -[hidden]right-> c\n@enduml\n');
  const layout = async () => {
    await page.goto('/#/tidy-ok.puml');
    await page.reload();
    const svg = page.locator('#pv-body .uml-page svg');
    await expect(svg).toBeVisible();
    return svg.evaluate((e) => e.outerHTML.replace(/id="[^"]*"/g, ''));
  };
  const plain = await layout();

  await page.locator('#settings').click();
  const dlg = page.locator('#set-dlg');
  await expect(dlg.locator('#set-tidy')).not.toBeChecked();
  await dlg.locator('#set-tidy').check();
  await dlg.getByRole('button', { name: 'Save' }).click();
  // :visible, because a hidden "Saved." from the previous save is still in the DOM
  await expect(dlg.locator('.gd-ok:visible')).toHaveText('Saved.');
  await dlg.getByRole('button', { name: 'Close' }).click();

  expect(await layout()).not.toBe(plain);
  await page.goto('/#/tidy-bad.puml');
  await expect(page.locator('#preview')).toContainText('Line 4:');

  await page.locator('#settings').click();
  await expect(dlg.locator('#set-tidy')).toBeChecked(); // the dialog shows the saved state before it is changed
  await dlg.locator('#set-tidy').uncheck();
  await dlg.getByRole('button', { name: 'Save' }).click();
  // :visible, because a hidden "Saved." from the previous save is still in the DOM
  await expect(dlg.locator('.gd-ok:visible')).toHaveText('Saved.');
  await dlg.getByRole('button', { name: 'Close' }).click();
  expect(await layout()).toBe(plain);
  for (const path of ['tidy-ok.puml', 'tidy-bad.puml']) await page.request.post('/api/delete', { data: { path } });
});

test('lists spec tool folders (.kiro), shows task progress and the diff of a changed file', async ({ page, request }) => {
  const g = await (await request.get('/api/git')).json();
  const tasks = '.kiro/specs/login/tasks.md';
  const reqs = '.kiro/specs/login/requirements.md';
  const put = (path: string, content: string) => request.put('/api/file?path=' + path, { data: { content, baseMtime: '', eol: 'lf' } });
  await put(tasks, '# Tasks\n\n- [x] 1. Model\n- [ ] 2. API\n  - [x] 2.1 Route\n  - [ ] 2.2 Tests\n');
  await put(reqs, '# Requirements\n\nThe user can log in.\n');
  await page.goto('/');

  // the hidden folder is listed and the folder summary adds up the progress of its files
  const folder = page.locator('#tree details > summary', { hasText: '.kiro' });
  await expect(folder).toBeVisible();
  await expect(folder.locator('.tasks')).toHaveText('2/4');

  // per-file chip, the toolbar chip, and the tasks: filters
  await page.goto('/#/' + tasks);
  const link = page.locator(`#tree a.file[data-path="${tasks}"]`);
  await expect(link.locator('.tasks')).toHaveText('2/4');
  await expect(page.locator('#doc-status .tasks')).toHaveText('2/4');
  await page.locator('#filter').fill('tasks:open');
  await expect(link).toHaveCount(1);
  await page.locator('#filter').fill('tasks:done');
  await expect(link).toHaveCount(0);
  await page.locator('#filter').fill('');

  // the changes since HEAD (an untracked file shows as all added)
  if (g.repo) {
    const btn = page.locator('#diff');
    await expect(btn).toBeVisible();
    await btn.click();
    await expect(page.locator('#diff-dlg')).toBeVisible();
    await expect(page.locator('#diff-path')).toHaveText(tasks);
    await expect(page.locator('#diff-stat .df-add-n')).toHaveText('+6');
    await expect(page.locator('#diff-body .df-add')).toHaveCount(6);
    await page.keyboard.press('Escape');
    await expect(page.locator('#diff-dlg')).toBeHidden();

    // the same diff from the changes dialog
    await page.locator('#foot .git-row').click();
    await page.locator(`.gd-row:has(.gd-path:text-is("${reqs}")) a:text-is("diff")`).click();
    await expect(page.locator('#diff-path')).toHaveText(reqs);
    await expect(page.locator('#diff-body')).toContainText('The user can log in.');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  }

  await request.post('/api/delete', { data: { path: tasks } });
  await request.post('/api/delete', { data: { path: reqs } });
});

test('review of all changes shows every changed file as one diff', async ({ page, request }) => {
  const g = await (await request.get('/api/git')).json();
  test.skip(!g.repo, 'needs a git repository');
  const a = 'review-a.md', b = 'review-b.md';
  const put = (path: string, content: string) => request.put('/api/file?path=' + path, { data: { content, baseMtime: '', eol: 'lf' } });
  await put(a, '# A\n\nfirst file line\n');
  await put(b, '# B\n\nsecond file line\n');
  await page.goto('/');

  await page.locator('#foot .git-row').click();
  await page.locator('#git-review').click();
  await expect(page.locator('#rv-dlg')).toBeVisible();

  // both files are in one scrolling page, with their diffs expanded
  const cardA = page.locator('.rv-file', { has: page.locator(`.rv-path:text("${a}")`) });
  const cardB = page.locator('.rv-file', { has: page.locator(`.rv-path:text("${b}")`) });
  await expect(cardA.locator('.df-add')).toHaveCount(3);
  await expect(cardB).toContainText('second file line');
  await expect(page.locator('#rv-stat')).toContainText('files');
  await expect(page.locator(`#rv-nav .rv-nav-row[data-path="${b}"]`)).toBeVisible();

  // marking a file as viewed collapses it; the other stays open
  await cardA.locator('.rv-viewed input').check();
  await expect(cardA).toHaveClass(/collapsed/);
  await expect(cardB).not.toHaveClass(/collapsed/);
  await page.locator('#rv-expand').click();
  await expect(cardA).not.toHaveClass(/collapsed/);
  await page.locator('#rv-collapse').click();
  await expect(cardB).toHaveClass(/collapsed/);

  // the view follows changes on disk
  await put(b, '# B\n\nsecond file changed again\n');
  await page.locator('#rv-expand').click();
  await expect(cardB).toContainText('second file changed again', { timeout: 10000 });

  await page.keyboard.press('Escape');
  await expect(page.locator('#rv-dlg')).toBeHidden();
  await request.post('/api/delete', { data: { path: a } });
  await request.post('/api/delete', { data: { path: b } });
});

test('review can be compared with another branch', async ({ page, request }) => {
  const g = await (await request.get('/api/git')).json();
  test.skip(!g.repo, 'needs a git repository');
  // the shared work folder has no commits, so the branch and its diff are stubbed (the git side is covered by the Go tests)
  const ref = 'refs/heads/main';
  await page.route('**/api/git/refs', (r) => r.fulfill({ json: [{ name: 'main', ref }] }));
  await page.route('**/api/git/review?base=*', (r) => r.fulfill({ json: {
    base: ref, added: 1, removed: 0,
    files: [{ path: 'since-main.md', status: 'A', diff: '@@ -0,0 +1,1 @@\n+added on this branch\n', added: 1, removed: 0 }],
  } }));
  await page.goto('/');
  await page.locator('#foot .git-row').click();
  await page.locator('#git-review').click();
  await page.locator('#rv-base').selectOption(ref);
  await expect(page.locator('#rv-files')).toContainText('added on this branch');
  await expect(page.locator('.rv-file')).toHaveCount(1);

  // the choice is kept when the review is opened again, and HEAD brings the local changes back
  await page.keyboard.press('Escape');
  await page.locator('#foot .git-row').click();
  await page.locator('#git-review').click();
  await expect(page.locator('#rv-base')).toHaveValue(ref);
  await page.locator('#rv-base').selectOption('');
  await expect(page.locator('#rv-files')).not.toContainText('added on this branch');
});

test('outline, word count and folding sections of a Markdown file', async ({ page, request }) => {
  const path = 'longdoc.md';
  const content = '---\nstatus: draft\n---\n# Long doc\n\nIntro with five words.\n\n## First\n\nOne two three.\n\n### Detail\n\nFour five six seven.\n\n## Second\n\nEight nine.\n\n```\ncode is not counted\n```\n';
  await request.put('/api/file?path=' + path, { data: { content, baseMtime: '', eol: 'lf' } });
  await page.goto('/#/' + path);

  // 2 + 4 (title, intro) + 1 + 3 (First) + 1 + 4 (Detail) + 1 + 2 (Second) = 18 words, code excluded
  await expect(page.locator('#doc-words')).toContainText('18 words');
  await page.locator('#filter').fill('words:>10');
  await expect(page.locator(`#tree a.file[data-path="${path}"]`)).toHaveCount(1);
  await page.locator('#filter').fill('words:<10');
  await expect(page.locator(`#tree a.file[data-path="${path}"]`)).toHaveCount(0);
  await page.locator('#filter').fill('');

  // the outline lists the sections with their length (a section includes its subsections)
  await page.locator('#outline').click();
  const rows = page.locator('#outline-panel .ol-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(1).locator('.ol-words')).toHaveText('9'); // First: 1 + 3 + 1 + 4
  await expect(rows.nth(2).locator('.ol-words')).toHaveText('5'); // Detail

  // folding: one section, then all, then back
  const first = page.locator('.md > h2', { hasText: 'First' });
  await first.hover();
  await first.locator('.fold-btn').click();
  await expect(page.locator('.md > .fold-hidden')).toHaveCount(3); // its paragraph, the Detail heading and the Detail paragraph
  await expect(page.locator('.md > h2', { hasText: 'Second' })).toBeVisible();
  await page.locator('#outline-panel').getByRole('button', { name: 'Expand all' }).click();
  await expect(page.locator('.md > .fold-hidden')).toHaveCount(0);
  await page.locator('#outline-panel').getByRole('button', { name: 'Collapse all' }).click();
  await expect(page.locator('.md > h2.folded')).toHaveCount(2);
  await expect(page.locator('.md > p', { hasText: 'Eight nine' })).toBeHidden();

  // the folds survive a re-render of the preview
  await page.locator('#editor .cm-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nMore words.');
  await expect(page.locator('#doc-words')).toContainText('20 words');
  await expect(page.locator('.md > h2.folded')).toHaveCount(2);
  await page.request.post('/api/delete', { data: { path } });
});

test('OpenAPI documents split into several files render completely and follow edits of the fragments', async ({ page, request }) => {
  const put = (p: string, content: string) => request.put('/api/file?path=' + p, { data: { content, baseMtime: '', eol: 'lf' } });
  const base = 'splitapi';
  await put(`${base}/openapi.yaml`, [
    'openapi: 3.0.3', 'info: {title: Split, version: "1"}', 'paths:', '  /pets:', '    $ref: ./paths/pets.yaml',
    'components:', '  schemas:', '    Local:', '      type: object', '    Missing:', '      $ref: ./nope.yaml', '    Remote:', '      $ref: https://example.com/x.yaml', '',
  ].join('\n'));
  await put(`${base}/paths/pets.yaml`, [
    'get:', '  summary: List pets', '  responses:', "    '200':", '      description: ok', '      content:', '        application/json:', '          schema:',
    '            type: array', '            items:', "              $ref: '../schemas/pet.yaml#/Pet'", '',
  ].join('\n'));
  await put(`${base}/schemas/pet.yaml`, 'Pet:\n  type: object\n  properties:\n    name:\n      type: string\n    parent:\n      $ref: "#/Pet"\n    kids:\n      type: array\n      items:\n        $ref: ./node.yaml\n');
  await put(`${base}/schemas/node.yaml`, 'type: object\nproperties:\n  next:\n    $ref: ./node.yaml\n');

  await page.goto(`/#/${base}/openapi.yaml`);
  // the path from the other file is there, a recursive model does not hang the page
  await expect(page.locator('.swagger-ui .opblock-summary-path', { hasText: '/pets' })).toBeVisible();
  await expect(page.locator('.swagger-ui .opblock-summary-description', { hasText: 'List pets' })).toBeVisible();
  // problems are reported, the rest still renders
  await expect(page.locator('#pv-error')).toContainText('Unresolved references');
  await expect(page.locator('#pv-error')).toContainText('nope.yaml');
  await expect(page.locator('#pv-error')).toContainText('example.com');
  // the fragments are listed so they can be opened and edited
  await expect(page.locator(`#tree a.file[data-path="${base}/paths/pets.yaml"] .badge`)).toHaveText('DAT');
  await expect(page.locator(`#tree a.file[data-path="${base}/schemas/pet.yaml"]`)).toHaveCount(1);

  // editing a fragment updates the open document
  await put(`${base}/paths/pets.yaml`, 'get:\n  summary: List all pets\n  responses:\n    "200":\n      description: ok\n');
  await expect(page.locator('.swagger-ui .opblock-summary-description', { hasText: 'List all pets' })).toBeVisible({ timeout: 15000 });

  for (const f of ['openapi.yaml', 'paths/pets.yaml', 'schemas/pet.yaml', 'schemas/node.yaml']) await request.post('/api/delete', { data: { path: `${base}/${f}` } });
});

test('agent context files (AGENTS.md, steering) are pinned as the context group', async ({ page, request }) => {
  const put = (p: string, content: string) => request.put('/api/file?path=' + p, { data: { content, baseMtime: '', eol: 'lf' } });
  await put('AGENTS.md', '# Agents\n\nAlways run the tests.\n');
  await put('.kiro/steering/tech.md', '# Tech\n\nGo and TypeScript.\n');
  await put('.kiro/specs/login/requirements.md', '# Login\n\nThe user can log in.\n');
  await page.goto('/');

  const group = page.locator('#tree details.group[data-group="context"]');
  await expect(group).toBeVisible();
  await expect(group.locator('summary')).toContainText('Context');
  await expect(group.locator('a.file')).toHaveCount(2);
  await expect(group.locator('a.file[data-path="AGENTS.md"]')).toHaveCount(1);
  // pinned, so not repeated in the tree; the feature spec stays in its folder
  await expect(page.locator('#tree a.file[data-path="AGENTS.md"]')).toHaveCount(1);
  await expect(page.locator('#tree details[data-dir=".kiro"] a.file[data-path=".kiro/specs/login/requirements.md"]')).toHaveCount(1);
  await expect(page.locator('#tree details[data-dir=".kiro"] a.file[data-path=".kiro/steering/tech.md"]')).toHaveCount(0);

  // the toolbar names the group; clicking it lists the group
  await group.locator('a.file[data-path="AGENTS.md"]').click();
  await expect(page.locator('#title')).toHaveText('AGENTS.md');
  await expect(page.locator('#doc-status .group-chip')).toHaveText('context');
  await page.locator('#doc-status .group-chip').click();
  await expect(page.locator('#filter')).toHaveValue('group:context');
  await expect(page.locator('#tree a.file')).toHaveCount(2);
  await page.locator('#filter').fill('group:adr');
  await expect(page.locator('#tree a.file')).toHaveCount(0);
  await page.locator('#filter').fill('');

  for (const p of ['AGENTS.md', '.kiro/steering/tech.md', '.kiro/specs/login/requirements.md']) await request.post('/api/delete', { data: { path: p } });
});
