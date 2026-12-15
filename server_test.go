package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
)

const testHost = "127.0.0.1:4747"

func newTestServer(t *testing.T, mutate func(*config)) (*Server, string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config{host: "127.0.0.1", port: 4747}
	if mutate != nil {
		mutate(cfg)
	}
	static := fstest.MapFS{"index.html": {Data: []byte("<html>ok</html>")}}
	return newServer(cfg, root, static, 4747), root
}

func write(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

type resp struct {
	code int
	body string
	hdr  http.Header
}

func do(s *Server, method, target, body string, hdr map[string]string) resp {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	req.Host = testHost
	for k, v := range hdr {
		if k == "Host" {
			req.Host = v
			continue
		}
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	s.routes().ServeHTTP(rec, req)
	b, _ := io.ReadAll(rec.Result().Body)
	return resp{rec.Code, string(b), rec.Result().Header}
}

var jsonCT = map[string]string{"Content-Type": "application/json"}

func TestResolveConfinesPathsToRoot(t *testing.T) {
	s, root := newTestServer(t, nil)
	outside := t.TempDir()
	write(t, outside, "secret.md", "secret")
	if err := os.Symlink(filepath.Join(outside, "secret.md"), filepath.Join(root, "link.md")); err != nil {
		t.Skip("symlinks not available:", err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "linkdir")); err != nil {
		t.Skip("symlinks not available:", err)
	}
	write(t, root, "ok/inside.md", "x")

	bad := []string{
		"", "../secret.md", "a/../b.md", "/etc/passwd", "..", ".hidden/x.md", "a/.git/x.md",
		"node_modules/x.md", `a\b.md`, "a//b.md", "link.md", "linkdir/secret.md", "linkdir/new.md",
	}
	for _, p := range bad {
		if _, err := s.resolve(p); err == nil {
			t.Errorf("resolve(%q) should fail", p)
		}
	}
	for _, p := range []string{"ok/inside.md", "ok/new.md", "brand/new/dir/x.md"} {
		if _, err := s.resolve(p); err != nil {
			t.Errorf("resolve(%q) should succeed: %v", p, err)
		}
	}
}

func TestScanKindsAndVisibility(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "a.md", "# a")
	write(t, root, "d/b.puml", "@startuml\n@enduml")
	write(t, root, "c.mmd", "flowchart TD\nA-->B")
	write(t, root, "p.bpmn", "<definitions/>")
	write(t, root, "d.dmn", "<definitions/>")
	write(t, root, "w.drawio", "<mxfile/>")
	write(t, root, "x.excalidraw", "{}")
	write(t, root, "g.dot", "digraph {}")
	write(t, root, "f.feature", "Feature: x")
	write(t, root, "s.schema.json", "{}")
	write(t, root, "s2.yaml", "$schema: http://json-schema.org/draft-07/schema#\ntype: object\n")
	write(t, root, "roles.csv", "role,desc\nadmin,all")
	write(t, root, "api.yaml", "openapi: 3.0.3\ninfo: {}\n")
	write(t, root, "swag.json", `{"swagger": "2.0"}`)
	write(t, root, "events.yaml", "asyncapi: 3.0.0\ninfo: {}\n")
	write(t, root, "other.yaml", "services:\n  web: {}\n")
	write(t, root, "package.json", `{"name":"x"}`)
	write(t, root, ".hidden/h.md", "h")
	write(t, root, "node_modules/n.md", "n")
	write(t, root, "notes.txt", "t")

	got := map[string]string{}
	files, err := s.sc.scan()
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		got[f.Path] = f.Kind
	}
	want := map[string]string{
		"a.md": "markdown", "d/b.puml": "plantuml", "c.mmd": "mermaid", "p.bpmn": "bpmn", "w.drawio": "drawio", "x.excalidraw": "excalidraw", "d.dmn": "dmn", "g.dot": "dot", "f.feature": "gherkin", "s.schema.json": "jsonschema", "s2.yaml": "jsonschema", "roles.csv": "csv",
		"api.yaml": "openapi", "swag.json": "openapi", "events.yaml": "asyncapi",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("scan mismatch\n got  %v\n want %v", got, want)
	}

	s.sc.includeData = true
	files, _ = s.sc.scan()
	kinds := map[string]string{}
	for _, f := range files {
		kinds[f.Path] = f.Kind
	}
	if kinds["other.yaml"] != "data" || kinds["package.json"] != "data" {
		t.Errorf("--include-data should list other yaml/json as data, got %v", kinds)
	}
}

func TestFileRoundTripPreservesCRLFAndDetectsConflicts(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "crlf.md", "one\r\ntwo\r\n")

	r := do(s, "GET", "/api/file?path=crlf.md", "", nil)
	if r.code != 200 {
		t.Fatalf("GET: %d %s", r.code, r.body)
	}
	var fr fileResponse
	if err := json.Unmarshal([]byte(r.body), &fr); err != nil {
		t.Fatal(err)
	}
	if fr.EOL != "crlf" || fr.Content != "one\ntwo\n" {
		t.Fatalf("unexpected read: %+v", fr)
	}

	put := func(content, base, eol string) resp {
		b, _ := json.Marshal(putRequest{Content: content, BaseMtime: base, EOL: eol})
		return do(s, "PUT", "/api/file?path=crlf.md", string(b), jsonCT)
	}
	r = put("one\ntwo\nthree\n", fr.Mtime, "crlf")
	if r.code != 200 {
		t.Fatalf("PUT: %d %s", r.code, r.body)
	}
	disk, _ := os.ReadFile(filepath.Join(root, "crlf.md"))
	if string(disk) != "one\r\ntwo\r\nthree\r\n" {
		t.Fatalf("CRLF not preserved: %q", disk)
	}

	// A save based on the old mtime must be rejected...
	if r = put("x", fr.Mtime, "crlf"); r.code != http.StatusConflict {
		t.Fatalf("expected 409, got %d %s", r.code, r.body)
	}
	// ...but an explicit overwrite (empty baseMtime) succeeds.
	if r = put("forced\n", "", "lf"); r.code != 200 {
		t.Fatalf("forced PUT: %d %s", r.code, r.body)
	}
	// No temp files may be left behind.
	entries, _ := os.ReadDir(root)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Errorf("leftover temp file %s", e.Name())
		}
	}
}

func TestCreateFileInNewDirectory(t *testing.T) {
	s, root := newTestServer(t, nil)
	r := do(s, "PUT", "/api/file?path=docs/deep/new.md", `{"content":"# New\n","baseMtime":"","eol":"lf"}`, jsonCT)
	if r.code != 200 {
		t.Fatalf("create: %d %s", r.code, r.body)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "docs/deep/new.md")); string(b) != "# New\n" {
		t.Fatalf("content: %q", b)
	}
}

func TestMoveFile(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "a.md", "a")
	write(t, root, "docs/b.md", "b")

	if r := do(s, "POST", "/api/move", `{"from":"a.md","to":"docs/deep/a.md"}`, jsonCT); r.code != 200 {
		t.Fatalf("move: %d %s", r.code, r.body)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "docs/deep/a.md")); string(b) != "a" {
		t.Fatalf("moved content: %q", b)
	}
	if _, err := os.Stat(filepath.Join(root, "a.md")); !os.IsNotExist(err) {
		t.Fatal("source still exists")
	}
	if r := do(s, "POST", "/api/move", `{"from":"docs/deep/a.md","to":"docs/b.md"}`, jsonCT); r.code != 409 {
		t.Errorf("existing target: want 409, got %d", r.code)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "docs/b.md")); string(b) != "b" {
		t.Error("existing file was overwritten")
	}
	for _, body := range []string{
		`{"from":"docs/b.md","to":"../b.md"}`,
		`{"from":"docs/b.md","to":"docs/b.go"}`,
		`{"from":"../x.md","to":"x.md"}`,
	} {
		if r := do(s, "POST", "/api/move", body, jsonCT); r.code != 400 {
			t.Errorf("%s: want 400, got %d", body, r.code)
		}
	}
	ro, rroot := newTestServer(t, func(c *config) { c.readonly = true })
	write(t, rroot, "a.md", "a")
	if r := do(ro, "POST", "/api/move", `{"from":"a.md","to":"b.md"}`, jsonCT); r.code != 403 {
		t.Errorf("read-only: want 403, got %d", r.code)
	}
}

func TestCopyAndDeleteFile(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "a.md", "a")
	if r := do(s, "POST", "/api/copy", `{"from":"a.md","to":"docs/a copy.md"}`, jsonCT); r.code != 200 {
		t.Fatalf("copy: %d %s", r.code, r.body)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "docs/a copy.md")); string(b) != "a" {
		t.Fatalf("copied content: %q", b)
	}
	if r := do(s, "POST", "/api/copy", `{"from":"a.md","to":"docs/a copy.md"}`, jsonCT); r.code != 409 {
		t.Errorf("existing target: want 409, got %d", r.code)
	}
	if r := do(s, "POST", "/api/copy", `{"from":"a.md","to":"../a.md"}`, jsonCT); r.code != 400 {
		t.Errorf("traversal: want 400, got %d", r.code)
	}
	if r := do(s, "POST", "/api/delete", `{"path":"a.md"}`, jsonCT); r.code != 200 {
		t.Fatalf("delete: %d %s", r.code, r.body)
	}
	if _, err := os.Stat(filepath.Join(root, "a.md")); !os.IsNotExist(err) {
		t.Fatal("file still exists")
	}
	if r := do(s, "POST", "/api/delete", `{"path":"a.md"}`, jsonCT); r.code != 404 {
		t.Errorf("missing: want 404, got %d", r.code)
	}
	if r := do(s, "POST", "/api/delete", `{"path":"../x.md"}`, jsonCT); r.code != 400 {
		t.Errorf("traversal: want 400, got %d", r.code)
	}
	ro, rroot := newTestServer(t, func(c *config) { c.readonly = true })
	write(t, rroot, "a.md", "a")
	if r := do(ro, "POST", "/api/delete", `{"path":"a.md"}`, jsonCT); r.code != 403 {
		t.Errorf("read-only delete: want 403, got %d", r.code)
	}
	if r := do(ro, "POST", "/api/copy", `{"from":"a.md","to":"b.md"}`, jsonCT); r.code != 403 {
		t.Errorf("read-only copy: want 403, got %d", r.code)
	}
}

func TestWriteGuards(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "a.md", "a")
	body := `{"content":"x","baseMtime":""}`

	if r := do(s, "PUT", "/api/file?path=a.md", body, map[string]string{"Content-Type": "text/plain"}); r.code != 415 {
		t.Errorf("non-JSON content type: want 415, got %d", r.code)
	}
	if r := do(s, "PUT", "/api/file?path=a.md", body, map[string]string{"Content-Type": "application/json", "Origin": "http://evil.example"}); r.code != 403 {
		t.Errorf("foreign Origin: want 403, got %d", r.code)
	}
	if r := do(s, "PUT", "/api/file?path=a.md", body, map[string]string{"Content-Type": "application/json", "Origin": "http://" + testHost}); r.code != 200 {
		t.Errorf("same Origin: want 200, got %d %s", r.code, r.body)
	}
	if r := do(s, "PUT", "/api/file?path=main.go", body, jsonCT); r.code != 400 {
		t.Errorf("unsupported extension: want 400, got %d", r.code)
	}
	if r := do(s, "GET", "/api/file?path=../x.md", "", nil); r.code != 400 {
		t.Errorf("traversal: want 400, got %d", r.code)
	}
}

func TestReadOnlyRejectsWrites(t *testing.T) {
	s, root := newTestServer(t, func(c *config) { c.readonly = true })
	write(t, root, "a.md", "a")
	if r := do(s, "PUT", "/api/file?path=a.md", `{"content":"x","baseMtime":""}`, jsonCT); r.code != 403 {
		t.Fatalf("want 403, got %d", r.code)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "a.md")); string(b) != "a" {
		t.Fatal("file was modified in read-only mode")
	}
}

func TestHostCheckAgainstDNSRebinding(t *testing.T) {
	s, _ := newTestServer(t, nil)
	if r := do(s, "GET", "/api/files", "", map[string]string{"Host": "evil.example:4747"}); r.code != 403 {
		t.Errorf("foreign Host: want 403, got %d", r.code)
	}
	for _, h := range []string{"127.0.0.1:4747", "localhost:4747"} {
		if r := do(s, "GET", "/api/files", "", map[string]string{"Host": h}); r.code != 200 {
			t.Errorf("Host %s: want 200, got %d", h, r.code)
		}
	}
	r := do(s, "GET", "/", "", nil)
	if r.code != 200 || !strings.Contains(r.hdr.Get("Content-Security-Policy"), "default-src 'self'") {
		t.Errorf("index/CSP: %d %q", r.code, r.hdr.Get("Content-Security-Policy"))
	}
}

func TestAssetServesOnlyImagesAndSandboxesSVG(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "img/x.svg", `<svg xmlns="http://www.w3.org/2000/svg"/>`)
	write(t, root, "note.md", "x")
	r := do(s, "GET", "/api/asset?path=img/x.svg", "", nil)
	if r.code != 200 || !strings.HasPrefix(r.hdr.Get("Content-Security-Policy"), "sandbox") {
		t.Errorf("svg asset: %d csp=%q", r.code, r.hdr.Get("Content-Security-Policy"))
	}
	if r := do(s, "GET", "/api/asset?path=note.md", "", nil); r.code != 400 {
		t.Errorf("non-image asset: want 400, got %d", r.code)
	}
}

func TestSearch(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "a.md", "# Title\nOrders are immutable\nnothing here\nORDERS again\n")
	write(t, root, "b.puml", "@startuml\nOrderService -> X\n@enduml\n")

	var out struct {
		Results   []SearchHit `json:"results"`
		Truncated bool        `json:"truncated"`
	}
	get := func(q string) {
		out.Results = nil
		r := do(s, "GET", "/api/search?q="+q, "", nil)
		if r.code != 200 {
			t.Fatalf("search %q: %d %s", q, r.code, r.body)
		}
		if err := json.Unmarshal([]byte(r.body), &out); err != nil {
			t.Fatal(err)
		}
	}

	get("orders")
	if len(out.Results) != 3 {
		t.Fatalf("want 3 hits, got %+v", out.Results)
	}
	if h := out.Results[0]; h.Path != "a.md" || h.Line != 2 || h.Kind != "markdown" {
		t.Errorf("first hit: %+v", h)
	}
	if h := out.Results[2]; h.Path != "b.puml" || h.Line != 2 {
		t.Errorf("third hit: %+v", h)
	}
	get("x") // below minimum length
	if len(out.Results) != 0 {
		t.Errorf("1-char query must return nothing, got %+v", out.Results)
	}
	if !strings.Contains(do(s, "GET", "/api/search?q=zzzz", "", nil).body, `"results":[]`) {
		t.Error("empty result must be [] not null")
	}
}

func TestSearchLimitsResultsPerFile(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "big.md", strings.Repeat("needle\n", 100))
	var out struct {
		Results   []SearchHit `json:"results"`
		Truncated bool        `json:"truncated"`
	}
	r := do(s, "GET", "/api/search?q=needle", "", nil)
	if err := json.Unmarshal([]byte(r.body), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Results) != searchMaxPerFile || !out.Truncated {
		t.Fatalf("want %d hits + truncated, got %d truncated=%v", searchMaxPerFile, len(out.Results), out.Truncated)
	}
}

func TestPlantUMLEndpointWithoutBackend(t *testing.T) {
	s, _ := newTestServer(t, nil)
	if r := do(s, "POST", "/api/plantuml", "@startuml\n@enduml", nil); r.code != 501 {
		t.Fatalf("want 501 when no server/jar configured, got %d", r.code)
	}
	var info struct {
		Plantuml struct {
			Available bool `json:"available"`
		} `json:"plantuml"`
	}
	_ = json.Unmarshal([]byte(do(s, "GET", "/api/info", "", nil).body), &info)
	if info.Plantuml.Available {
		t.Error("info must report no server-side PlantUML so the browser engine is used")
	}
}

func TestPlantUMLServerBackend(t *testing.T) {
	var got string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = string(b)
		w.Header().Set("Content-Type", "image/svg+xml")
		io.WriteString(w, "<svg/>")
	}))
	defer backend.Close()
	s, _ := newTestServer(t, func(c *config) { c.puServer = backend.URL })
	r := do(s, "POST", "/api/plantuml", "@startuml\nA->B\n@enduml", nil)
	if r.code != 200 || r.body != "<svg/>" || !strings.Contains(got, "A->B") {
		t.Fatalf("server backend: %d %q (backend got %q)", r.code, r.body, got)
	}
}

func TestParseArgsAllowsFlagsAfterDirectory(t *testing.T) {
	cfg, err := parseArgs([]string{"./docs", "--port", "5000", "--no-open", "--readonly"})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.root != "./docs" || cfg.port != 5000 || !cfg.portSet || !cfg.noOpen || !cfg.readonly {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	if _, err := parseArgs([]string{"a", "b"}); err == nil {
		t.Error("two directories must be rejected")
	}
	cfg, _ = parseArgs(nil)
	if cfg.root != "." || cfg.port != 4747 || cfg.portSet {
		t.Errorf("defaults: %+v", cfg)
	}
}

func TestIsHomebrewPath(t *testing.T) {
	for path, want := range map[string]bool{
		"/opt/homebrew/Cellar/specli/0.3.3/bin/specli":              true,
		"/usr/local/Cellar/specli/0.3.3/bin/specli":                 true,
		"/home/linuxbrew/.linuxbrew/Cellar/specli/0.3.3/bin/specli": true,
		"/usr/local/bin/specli":                                     false,
		"/opt/homebrew/bin/specli":                                  false, // unresolved symlink, callers resolve first
	} {
		if got := isHomebrewPath(path); got != want {
			t.Errorf("isHomebrewPath(%q) = %v, want %v", path, got, want)
		}
	}
}

func TestGitStatus(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		c := exec.Command(bin, append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@t"}, args...)...)
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	if st := newGitProbe(dir, true).status(); !st.Available || st.Repo {
		t.Fatalf("plain dir: %+v", st)
	}
	if st := newGitProbe(dir, false).status(); st.Available {
		t.Fatalf("disabled: %+v", st)
	}
	run("init", "-b", "main")
	os.MkdirAll(filepath.Join(dir, "docs"), 0o755)
	os.WriteFile(filepath.Join(dir, "docs", "a.md"), []byte("# a\n"), 0o644)
	run("add", ".")
	run("commit", "-m", "init")
	os.WriteFile(filepath.Join(dir, "docs", "a.md"), []byte("# changed\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "docs", "new file.md"), []byte("x"), 0o644)
	// a subdirectory as the served root reports paths relative to itself
	st := newGitProbe(filepath.Join(dir, "docs"), true).status()
	if !st.Repo || st.Branch != "main" || st.Changed != 2 || st.Files["a.md"] != "M" || st.Files["new file.md"] != "?" {
		t.Fatalf("status: %+v", st)
	}
}

func TestGitCommit(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	run := func(args ...string) string {
		t.Helper()
		c := exec.Command(bin, append([]string{"-C", dir}, args...)...)
		c.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return string(out)
	}
	run("init", "-b", "main")
	os.WriteFile(filepath.Join(dir, "a.md"), []byte("a"), 0o644)
	run("add", ".")
	run("commit", "-m", "init")
	os.WriteFile(filepath.Join(dir, "a.md"), []byte("a2"), 0o644)
	os.WriteFile(filepath.Join(dir, "b.md"), []byte("b"), 0o644)
	os.WriteFile(filepath.Join(dir, "c.md"), []byte("c"), 0o644)
	t.Setenv("GIT_AUTHOR_NAME", "t")
	t.Setenv("GIT_AUTHOR_EMAIL", "t@t")
	t.Setenv("GIT_COMMITTER_NAME", "t")
	t.Setenv("GIT_COMMITTER_EMAIL", "t@t")
	g := newGitProbe(dir, true)
	if _, err := g.commit("x", []string{"../etc/passwd"}); err == nil {
		t.Fatal("expected refusal for a path without changes")
	}
	if _, err := g.commit(" ", []string{"a.md"}); err == nil {
		t.Fatal("expected refusal for an empty message")
	}
	if _, err := g.commit("update a, add b", []string{"a.md", "b.md"}); err != nil {
		t.Fatal(err)
	}
	st := g.status()
	if st.Changed != 1 || st.Files["c.md"] != "?" {
		t.Fatalf("only c.md should remain: %+v", st)
	}
	if out := run("log", "--oneline"); !strings.Contains(out, "update a, add b") {
		t.Fatalf("log: %s", out)
	}
}

func TestLintAndStatus(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "other.md", "# Other\n\ntext\n")
	write(t, root, "spec.md", "---\ntitle: X\nstatus: Approved\n---\n# Spec\n\n## Empty\n\n## Filled\nTODO write this `TBD` [ok](other.md#top) [bad](missing.md) [web](https://x.example/a.md)\n\n```\nTODO in code\n[c](nope.md)\n```\n")
	write(t, root, "bad.md", "---\nstatus: wip\n---\n# Bad\ntext\n")

	var files []FileInfo
	if r := do(s, "GET", "/api/files", "", nil); r.code != 200 || json.Unmarshal([]byte(r.body), &files) != nil {
		t.Fatalf("files: %d %s", r.code, r.body)
	}
	byPath := map[string]FileInfo{}
	for _, f := range files {
		byPath[f.Path] = f
	}
	if f := byPath["spec.md"]; f.Status != "approved" || f.Lint != 3 {
		t.Errorf("spec.md: status %q lint %d, want approved/3", f.Status, f.Lint)
	}
	if f := byPath["bad.md"]; f.Status != "wip" || f.Lint != 0 {
		t.Errorf("bad.md: status %q lint %d, want wip/0", f.Status, f.Lint)
	}
	if f := byPath["other.md"]; f.Lint != 0 || f.Status != "" {
		t.Errorf("other.md: %+v", f)
	}

	var issues []Issue
	r := do(s, "GET", "/api/lint?path=spec.md", "", nil)
	if err := json.Unmarshal([]byte(r.body), &issues); err != nil {
		t.Fatal(err, r.body)
	}
	want := []Issue{{7, "empty-section", "Empty section: Empty"}, {10, "placeholder", "Placeholder text: TODO"}, {10, "broken-link", "Broken link: missing.md"}}
	if !reflect.DeepEqual(issues, want) {
		t.Errorf("issues:\n got %+v\nwant %+v", issues, want)
	}
}

func TestSettingsAPI(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	cfgPath := filepath.Join(home, ".specli", "config.yaml")
	write(t, home, ".specli/config.yaml", "lint:\n  disable: [empty-section]\n  require-sections:\n    \"specs/**\": [Goal]\n")
	s, _ := newTestServer(t, nil)
	json := map[string]string{"Content-Type": "application/json"}

	if r := do(s, "GET", "/api/config", "", nil); r.code != 200 || !strings.Contains(r.body, `"builtin":["draft"`) {
		t.Fatalf("get: %d %s", r.code, r.body)
	}
	body := `{"aliases":{"approved":["Done","freigegeben"],"draft":["wip"]},"allowed":[],"extraPlaceholders":["WIP","<fill in>"]}`
	if r := do(s, "POST", "/api/config", body, json); r.code != 200 {
		t.Fatalf("save: %d %s", r.code, r.body)
	}
	b, _ := os.ReadFile(cfgPath)
	lc, err := parseLintConfig(string(b))
	if err != nil {
		t.Fatalf("saved file is invalid: %v\n%s", err, b)
	}
	if lc.aliases["done"] != "approved" || lc.aliases["wip"] != "draft" || !lc.disabled["empty-section"] || len(lc.require) != 1 || !lc.placeholders.MatchString("a <fill in> b") {
		t.Errorf("round trip lost data:\n%s", b)
	}
	for _, bad := range []string{
		`{"aliases":{"draft":["x"],"stale":["x"]}}`,
		`{"aliases":{"draft":["review"]}}`,
		`{"aliases":{"nope":["x"]}}`,
	} {
		if r := do(s, "POST", "/api/config", bad, json); r.code != 400 {
			t.Errorf("%s: %d", bad, r.code)
		}
	}

	ro, _ := newTestServer(t, func(c *config) { c.readonly = true })
	if r := do(ro, "POST", "/api/config", body, json); r.code != 403 {
		t.Errorf("readonly save: %d", r.code)
	}
	remote, _ := newTestServer(t, func(c *config) { c.host = "0.0.0.0"; c.readonly = true })
	if r := do(remote, "GET", "/api/config", "", nil); r.code != 403 {
		t.Errorf("remote read: %d", r.code)
	}
}

func TestHiddenFolders(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "a.md", "# a")
	write(t, root, ".kiro/specs/login/requirements.md", "# req")
	write(t, root, ".specify/memory/constitution.md", "# c")
	write(t, root, ".other/o.md", "# o")
	write(t, root, ".git/g.md", "# g")
	write(t, root, "node_modules/n.md", "# n")
	write(t, root, ".hidden.md", "# file")

	list := func() []string {
		files, err := s.sc.scan()
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, f := range files {
			out = append(out, f.Path)
		}
		return out
	}
	// default: only the folders spec tools use
	want := []string{".hidden.md", ".kiro/specs/login/requirements.md", ".specify/memory/constitution.md", "a.md"}
	if got := list(); !reflect.DeepEqual(got, want) {
		t.Fatalf("default scan\n got  %v\n want %v", got, want)
	}
	for p, ok := range map[string]bool{
		".kiro/specs/login/requirements.md": true, ".specify/memory/constitution.md": true,
		".other/o.md": false, ".git/g.md": false, "node_modules/n.md": false, ".hidden.md": false, ".kiro/.hidden.md": false,
	} {
		if _, err := s.resolve(p); (err == nil) != ok {
			t.Errorf("resolve(%q): err=%v, want ok=%v", p, err, ok)
		}
	}
	// the file API follows the listing
	if r := do(s, "GET", "/api/file?path=.kiro/specs/login/requirements.md", "", nil); r.code != 200 {
		t.Errorf("read .kiro file: %d %s", r.code, r.body)
	}
	if r := do(s, "GET", "/api/file?path=.other/o.md", "", nil); r.code == 200 {
		t.Errorf("hidden folder must not be readable by default")
	}

	// --include-hidden: every hidden folder, but never VCS data or dependencies
	s.cfg.includeHidden = true
	s.sc.includeHidden = true
	want = []string{".hidden.md", ".kiro/specs/login/requirements.md", ".other/o.md", ".specify/memory/constitution.md", "a.md"}
	if got := list(); !reflect.DeepEqual(got, want) {
		t.Fatalf("include-hidden scan\n got  %v\n want %v", got, want)
	}
	for p, ok := range map[string]bool{".other/o.md": true, ".git/g.md": false, "node_modules/n.md": false, ".hidden.md": false} {
		if _, err := s.resolve(p); (err == nil) != ok {
			t.Errorf("include-hidden resolve(%q): err=%v, want ok=%v", p, err, ok)
		}
	}
}

func TestParseIncludeHiddenFlag(t *testing.T) {
	cfg, err := parseArgs([]string{"docs", "--include-hidden"})
	if err != nil || !cfg.includeHidden {
		t.Fatalf("cfg=%+v err=%v", cfg, err)
	}
}

func TestTaskProgress(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, ".kiro/specs/login/tasks.md", "# Tasks\n\n- [x] 1. Model\n- [ ] 2. API\n  - [X] 2.1 Route\n  - [ ] 2.2 Tests\n* [ ] star\n1. [x] numbered\n\n```\n- [ ] in code\n```\n\n- [] not a task\n- [x]no space\n- [ ]\n")
	write(t, root, "plain.md", "# Plain\n\nnothing\n")
	files, err := s.sc.scan()
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		switch f.Path {
		case ".kiro/specs/login/tasks.md":
			if f.Tasks != 7 || f.TasksDone != 3 {
				t.Errorf("tasks: %d/%d, want 3/7", f.TasksDone, f.Tasks)
			}
		case "plain.md":
			if f.Tasks != 0 {
				t.Errorf("plain.md has no tasks, got %d", f.Tasks)
			}
		}
	}
}

func TestGitDiff(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		c := exec.Command(bin, append([]string{"-C", dir}, args...)...)
		c.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	read := func(p string) ([]byte, error) { return os.ReadFile(filepath.Join(dir, p)) }
	g := newGitProbe(dir, true)

	run("init", "-b", "main")
	os.WriteFile(filepath.Join(dir, "a.md"), []byte("one\ntwo\nthree\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "gone.md"), []byte("bye\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "old name.md"), []byte("keep\nthis\nfile\ncontent\n"), 0o644)
	// before the first commit every file is new
	if d, err := g.diff("a.md", read); err != nil || d.Status != "?" || d.Added != 3 || !strings.HasPrefix(d.Diff, "@@ -0,0 +1,3 @@\n+one\n") {
		t.Fatalf("untracked before first commit: %+v %v", d, err)
	}
	run("add", ".")
	run("commit", "-m", "init")

	os.WriteFile(filepath.Join(dir, "a.md"), []byte("one\n2\nthree\nfour\n"), 0o644)
	os.Remove(filepath.Join(dir, "gone.md"))
	os.Rename(filepath.Join(dir, "old name.md"), filepath.Join(dir, "new name.md"))
	os.WriteFile(filepath.Join(dir, "new.md"), []byte("n1\r\nn2\r\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "bin.dat"), []byte{1, 0, 2}, 0o644)
	run("add", "new name.md") // stage the rename target; git pairs it with the deleted source
	run("rm", "-q", "--cached", "old name.md")

	d, err := g.diff("a.md", read)
	if err != nil || d.Status != "M" || d.Added != 2 || d.Removed != 1 || !strings.HasPrefix(d.Diff, "@@ ") || !strings.Contains(d.Diff, "-two\n+2\n") {
		t.Fatalf("modified: %+v %v", d, err)
	}
	if d, err = g.diff("gone.md", read); err != nil || d.Status != "D" || d.Removed != 1 || d.Added != 0 {
		t.Fatalf("deleted: %+v %v", d, err)
	}
	if d, err = g.diff("new.md", read); err != nil || d.Status != "?" || d.Added != 2 || strings.Contains(d.Diff, "\r") {
		t.Fatalf("untracked: %+v %v", d, err)
	}
	if d, err = g.diff("bin.dat", read); err != nil || !d.Binary || d.Diff != "" {
		t.Fatalf("binary: %+v %v", d, err)
	}
	if _, err = g.diff("untouched.md", read); err == nil {
		t.Fatal("a file without changes must be refused")
	}
	if _, err = g.diff("../etc/passwd", read); err == nil {
		t.Fatal("a path outside the changes must be refused")
	}
}

func TestGitCompareWithBranch(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	s, root := newTestServer(t, nil)
	run := func(args ...string) {
		t.Helper()
		c := exec.Command(bin, append([]string{"-C", root}, args...)...)
		c.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	run("init", "-b", "main")
	write(t, root, "a.md", "one\n")
	write(t, root, "gone.md", "bye\n")
	write(t, root, "old.md", "keep\nthis\nfile\ncontent\n")
	run("add", ".")
	run("commit", "-m", "init")
	run("checkout", "-q", "-b", "feature")
	write(t, root, "a.md", "two\n")
	run("rm", "-q", "gone.md")
	run("mv", "old.md", "new.md")
	run("add", ".")
	run("commit", "-m", "feature work")
	// main moves on after the fork; that must not show up
	run("checkout", "-q", "main")
	write(t, root, "main-only.md", "main\n")
	run("add", ".")
	run("commit", "-m", "main work")
	run("update-ref", "refs/remotes/origin/main", "main")
	run("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
	run("checkout", "-q", "feature")
	write(t, root, "untracked.md", "u\n")

	r := do(s, "GET", "/api/git/refs", "", nil)
	want := `[{"name":"main","ref":"refs/heads/main"},{"name":"origin/main","ref":"refs/remotes/origin/main","remote":true}]`
	if r.code != 200 || strings.TrimSpace(r.body) != want {
		t.Fatalf("refs: %d %s", r.code, r.body)
	}
	review := func(sv *Server) map[string]string {
		t.Helper()
		rv, err := sv.git.diffAll("refs/heads/main", sv.readForDiff)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]string{}
		for _, f := range rv.Files {
			got[f.Path] = f.Status
			if f.Error != "" || f.Diff == "" && f.Status != "R" {
				t.Fatalf("%s: %+v", f.Path, f)
			}
		}
		return got
	}
	wantFiles := map[string]string{"a.md": "M", "gone.md": "D", "new.md": "R", "untracked.md": "?"}
	if got := review(s); !reflect.DeepEqual(got, wantFiles) {
		t.Fatalf("since main: %v", got)
	}
	for _, bad := range []string{"main", "HEAD~1", "--output=x", "refs/heads/feature", "refs/heads/nope"} {
		if r := do(s, "GET", "/api/git/review?base="+bad, "", nil); r.code != 400 {
			t.Fatalf("base %q: %d %s", bad, r.code, r.body)
		}
	}
	// serving a subfolder: paths are relative to it and changes outside stay out
	write(t, root, "sub/in.md", "in\n")
	run("add", "sub")
	run("commit", "-m", "sub")
	subServer, _ := newTestServer(t, nil)
	subServer.root = filepath.Join(root, "sub")
	subServer.git = newGitProbe(subServer.root, true)
	if got := review(subServer); !reflect.DeepEqual(got, map[string]string{"in.md": "A"}) {
		t.Fatalf("subfolder: %v", got)
	}
}

func TestGitDiffEndpoint(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	s, root := newTestServer(t, nil)
	c := exec.Command(bin, "-C", root, "init", "-b", "main")
	if out, err := c.CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	write(t, root, "a.md", "# a\n")
	r := do(s, "GET", "/api/git/diff?path=a.md", "", nil)
	if r.code != 200 || !strings.Contains(r.body, `"added":1`) || !strings.Contains(r.body, `+# a`) {
		t.Fatalf("diff: %d %s", r.code, r.body)
	}
	if r := do(s, "GET", "/api/git/diff?path=nope.md", "", nil); r.code != 400 {
		t.Fatalf("unchanged file: %d %s", r.code, r.body)
	}
	if r := do(s, "GET", "/api/git/diff", "", nil); r.code != 400 {
		t.Fatalf("missing path: %d", r.code)
	}
}

func TestReferencedFragmentsAreListed(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "api/openapi.yaml", "openapi: 3.0.3\ninfo: {}\npaths:\n  /pets:\n    $ref: './paths/pets.yaml'\ncomponents:\n  schemas:\n    Pet:\n      $ref: \"../schemas/pet.yaml#/Pet\"\n    Remote:\n      $ref: https://example.com/x.yaml\n")
	write(t, root, "api/paths/pets.yaml", "get:\n  responses:\n    '200':\n      content:\n        application/json:\n          schema:\n            $ref: '../../schemas/tag.json'\n")
	write(t, root, "schemas/pet.yaml", "Pet:\n  properties:\n    tag:\n      $ref: ./tag.json\n")
	write(t, root, "schemas/tag.json", `{"type": "string", "x": {"$ref": "../../nope.yaml"}}`)
	write(t, root, "schemas/unrelated.yaml", "services:\n  web: {}\n")

	files, err := s.sc.scan()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, f := range files {
		got[f.Path] = f.Kind
	}
	want := map[string]string{
		"api/openapi.yaml": "openapi", "api/paths/pets.yaml": "data", "schemas/pet.yaml": "data", "schemas/tag.json": "data",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("scan mismatch\n got  %v\n want %v", got, want)
	}
}

func TestMarkdownWordCount(t *testing.T) {
	res := lintMarkdown("---\nstatus: draft\ntitle: not counted\n---\n# Title two\n\nHello big world.\n\n```\ncode words here\n```\nmore\n", nil)
	if res.words != 6 { // heading (2) + sentence (3) + "more"; front matter and code are not prose
		t.Fatalf("words = %d, want 6", res.words)
	}
}

func TestFileGroups(t *testing.T) {
	s, root := newTestServer(t, nil)
	write(t, root, "AGENTS.md", "# Agents\n\nrules\n")
	write(t, root, "docs/CLAUDE.md", "# Claude\n\nrules\n")
	write(t, root, ".kiro/steering/tech.md", "# Tech\n\nstack\n")
	write(t, root, ".kiro/specs/login/requirements.md", "# Req\n\nlogin\n")
	write(t, root, ".specify/memory/constitution.md", "# C\n\narticles\n")
	write(t, root, ".github/copilot-instructions.md", "# Copilot\n\nrules\n")
	write(t, root, "decisions/001.md", "# ADR\n\nwhy\n")
	write(t, root, "README.md", "# Readme\n\nhi\n")

	groups := func() map[string]string {
		files, err := s.sc.scan()
		if err != nil {
			t.Fatal(err)
		}
		m := map[string]string{}
		for _, f := range files {
			m[f.Path] = f.Group
		}
		return m
	}
	want := map[string]string{
		"AGENTS.md": "context", "docs/CLAUDE.md": "context", ".kiro/steering/tech.md": "context", ".specify/memory/constitution.md": "context",
		".github/copilot-instructions.md": "context", ".kiro/specs/login/requirements.md": "", "decisions/001.md": "", "README.md": "",
	}
	if got := groups(); !reflect.DeepEqual(got, want) {
		t.Fatalf("default groups\n got  %v\n want %v", got, want)
	}

	// a project config adds a group and replaces the list of the built-in one
	write(t, root, ".specli.yml", "groups:\n  adr: [\"decisions/**\"]\n  context: [AGENTS.md]\n")
	want["docs/CLAUDE.md"], want[".kiro/steering/tech.md"], want[".specify/memory/constitution.md"], want[".github/copilot-instructions.md"] = "", "", "", ""
	want["decisions/001.md"] = "adr"
	if got := groups(); !reflect.DeepEqual(got, want) {
		t.Fatalf("configured groups\n got  %v\n want %v", got, want)
	}

	// an empty list removes a group
	write(t, root, ".specli.yml", "groups:\n  context: []\n")
	if got := groups(); got["AGENTS.md"] != "" {
		t.Fatalf("context should be removed: %v", got)
	}

	if _, err := parseLintConfig("groups:\n  bad: just-a-string-is-fine\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := parseLintConfig("groups: nope\n"); err == nil {
		t.Fatal("groups must be a mapping")
	}
}

func TestSettingsPlantumlTidy(t *testing.T) {
	tree := map[string]any{}
	if err := applySettings(tree, settingsView{Aliases: map[string][]string{}, PlantumlTidy: true}); err != nil {
		t.Fatal(err)
	}
	if !settingsFromTree("", tree).PlantumlTidy || !tidyFromTree(tree) {
		t.Fatalf("tidy not stored: %v", tree)
	}
	var b strings.Builder
	if err := writeYAMLMap(&b, tree, 0, nil); err != nil {
		t.Fatal(err)
	}
	if err := applyLintConfig(defaultLintConfig(), b.String()); err != nil {
		t.Fatalf("config with tidy is rejected: %v", err)
	}
	back, err := miniYAML(b.String())
	if err != nil || !tidyFromTree(back) {
		t.Fatalf("tidy lost in %q (%v)", b.String(), err)
	}
	if err := applySettings(tree, settingsView{Aliases: map[string][]string{}}); err != nil {
		t.Fatal(err)
	}
	if tidyFromTree(tree) {
		t.Fatal("tidy should be off by default after clearing")
	}
}

func TestSettingsKeepGroups(t *testing.T) {
	tree, err := miniYAML("groups:\n  context: [AGENTS.md, \"docs/**\"]\nstatuses: [draft]\n")
	if err != nil {
		t.Fatal(err)
	}
	if err := applySettings(tree, settingsView{Aliases: map[string][]string{}}); err != nil {
		t.Fatal(err)
	}
	var sb strings.Builder
	if err := writeYAMLMap(&sb, tree, 0, nil); err != nil {
		t.Fatal(err)
	}
	out := sb.String()
	if !strings.Contains(out, "groups:") || !strings.Contains(out, "AGENTS.md") || !strings.Contains(out, "docs/**") {
		t.Fatalf("groups lost when saving settings:\n%s", out)
	}
}

func TestAllFlagListsEveryTextFile(t *testing.T) {
	list := func(s *Server) map[string]string {
		files, err := s.sc.scan()
		if err != nil {
			t.Fatal(err)
		}
		m := map[string]string{}
		for _, f := range files {
			m[f.Path] = f.Kind
		}
		return m
	}
	setup := func(root string) {
		write(t, root, "a.md", "# A\n")
		write(t, root, "notes.txt", "plain text\n")
		write(t, root, "Makefile", "all:\n\techo hi\n")
		write(t, root, "src/main.go", "package main\n")
		write(t, root, "other.yaml", "a: 1\n")
		write(t, root, "bin.dat", "ab\x00cd")
		write(t, root, "latin1.txt", "caf\xe9")
		write(t, root, "node_modules/x/y.txt", "skipped\n")
	}

	s, root := newTestServer(t, nil)
	setup(root)
	if got := list(s); !reflect.DeepEqual(got, map[string]string{"a.md": "markdown"}) {
		t.Fatalf("default scan: %v", got)
	}
	if r := do(s, "GET", "/api/file?path=notes.txt", "", nil); r.code != 400 {
		t.Errorf("without --all a .txt must stay unsupported, got %d", r.code)
	}

	s, root = newTestServer(t, func(c *config) { c.all = true })
	setup(root)
	want := map[string]string{"a.md": "markdown", "notes.txt": "data", "Makefile": "data", "src/main.go": "data", "other.yaml": "data"}
	if got := list(s); !reflect.DeepEqual(got, want) {
		t.Fatalf("--all scan\n got  %v\n want %v", got, want)
	}
	if r := do(s, "GET", "/api/file?path=notes.txt", "", nil); r.code != 200 {
		t.Fatalf("GET notes.txt: %d %s", r.code, r.body)
	}
	if r := do(s, "PUT", "/api/file?path=notes.txt", `{"content":"changed\n","baseMtime":"","eol":"lf"}`, jsonCT); r.code != 200 {
		t.Fatalf("PUT notes.txt: %d %s", r.code, r.body)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "notes.txt")); string(b) != "changed\n" {
		t.Errorf("notes.txt not saved: %q", b)
	}
	if r := do(s, "GET", "/api/file?path=../x.txt", "", nil); r.code == 200 {
		t.Errorf("path escape must fail even with --all")
	}
}

func TestGitDiffSinceBranch(t *testing.T) {
	bin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	dir := t.TempDir()
	run := func(args ...string) {
		t.Helper()
		c := exec.Command(bin, append([]string{"-C", dir}, args...)...)
		c.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	read := func(p string) ([]byte, error) { return os.ReadFile(filepath.Join(dir, p)) }
	g := newGitProbe(dir, true)
	run("init", "-b", "main")
	os.WriteFile(filepath.Join(dir, "a.md"), []byte("one\n"), 0o644)
	run("add", ".")
	run("commit", "-m", "init")
	run("branch", "base")
	os.WriteFile(filepath.Join(dir, "a.md"), []byte("one\ntwo\n"), 0o644)
	run("commit", "-am", "two")

	if _, err := g.diffSince("a.md", "", read); err == nil {
		t.Fatal("a committed file has no change against HEAD")
	}
	d, err := g.diffSince("a.md", "refs/heads/base", read)
	if err != nil || d.Added != 1 || d.Removed != 0 {
		t.Fatalf("since base: %+v %v", d, err)
	}
	if _, err := g.diffSince("a.md", "--output=x", read); err == nil {
		t.Fatal("an unlisted base must be refused")
	}
}
