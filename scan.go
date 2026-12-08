package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// FileInfo describes one spec artifact below the served root.
type FileInfo struct {
	Path  string `json:"path"`  // slash separated, relative to root
	Kind  string `json:"kind"`  // markdown | plantuml | mermaid | bpmn | dmn | dot | drawio | excalidraw | gherkin | jsonschema | csv | openapi | asyncapi | data
	Size  int64  `json:"size"`  // bytes
	Mtime string `json:"mtime"` // UnixNano as string (exceeds JS safe integer range)

	Status string `json:"status,omitempty"` // Markdown front matter "status", lower case
	Lint   int    `json:"lint,omitempty"`   // number of lint issues (Markdown only)

	Tasks     int    `json:"tasks,omitempty"`     // "- [ ]" / "- [x]" task list items (Markdown only)
	TasksDone int    `json:"tasksDone,omitempty"` // how many of them are ticked
	Group     string `json:"group,omitempty"`     // name of the configured group the file belongs to (default group: context)

	Words int `json:"words,omitempty"` // words of the prose (Markdown only; front matter and code blocks excluded)
}

var (
	// also matches minified JSON such as {"openapi":"3.0.0",...}
	openapiRe = regexp.MustCompile(`(?m)(?:^|[{,])\s*"?(?:openapi|swagger)"?\s*:`)
	// a top-level "$schema" key marks a JSON Schema document
	jsonschemaRe = regexp.MustCompile(`(?m)(?:^|[{,])\s*"?\$schema"?\s*:`)
	asyncapiRe   = regexp.MustCompile(`(?m)(?:^|[{,])\s*"?asyncapi"?\s*:`)
	errTooMany   = errors.New("too many files")
	// "$ref: ./schemas/pet.yaml#/Pet" or "\"$ref\": \"pet.json\"": captures the file part
	refRe = regexp.MustCompile(`\$ref"?\s*:\s*["']?([^"'\s#},]+)`)
)

const (
	maxFiles    = 20000
	maxFileSize = 5 << 20
)

// kindByExt returns the raw kind for a file name ("data" for yaml/json that
// still needs content sniffing) or "" if the file type is not supported.
func kindByExt(name string) string {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".md", ".markdown":
		return "markdown"
	case ".puml", ".plantuml", ".pu", ".iuml", ".wsd":
		return "plantuml"
	case ".mmd", ".mermaid":
		return "mermaid"
	case ".bpmn":
		return "bpmn"
	case ".dmn":
		return "dmn"
	case ".drawio", ".dio":
		return "drawio"
	case ".excalidraw":
		return "excalidraw"
	case ".dot", ".gv":
		return "dot"
	case ".feature":
		return "gherkin"
	case ".csv", ".tsv":
		return "csv"
	case ".yaml", ".yml", ".json":
		return "data"
	}
	return ""
}

// Hidden folders are skipped, except the ones spec and agent tools keep their files in
// (.kiro, .specify, .claude, .cursor, .github). --include-hidden lists every hidden folder.
// Version control data, dependencies and tool caches are never listed.
var (
	specHiddenDirs = map[string]bool{".kiro": true, ".specify": true, ".claude": true, ".cursor": true, ".github": true}
	neverDirs      = map[string]bool{
		"node_modules": true, ".git": true, ".hg": true, ".svn": true, ".idea": true, ".vscode": true,
		".venv": true, ".cache": true, ".next": true, ".gradle": true, ".terraform": true,
	}
)

func skipDir(name string, includeHidden bool) bool {
	if neverDirs[name] {
		return true
	}
	if !strings.HasPrefix(name, ".") {
		return false
	}
	return !includeHidden && !specHiddenDirs[name]
}

type detectKey struct {
	path  string
	mtime int64
	size  int64
}

type scanner struct {
	root          string
	includeData   bool
	all           bool // --all: also list every other text file (editor only)
	includeHidden bool
	mu            sync.Mutex
	cache         map[detectKey]string
	lintCache     map[detectKey]lintResult
	refCache      map[detectKey][]string // file targets of $refs, per file version
	lc            *lintConfig            // from ~/.specli/config.yaml and .specli.yml
	cfgStamp      string                 // identifies the loaded config file version
	cfgErr        error
}

func newScanner(root string, includeData bool) *scanner {
	return &scanner{root: root, includeData: includeData, cache: map[detectKey]string{}, lintCache: map[detectKey]lintResult{}, refCache: map[detectKey][]string{}, lc: defaultLintConfig()}
}

// refreshConfig reloads ~/.specli/config.yaml and .specli.yml when one was added, changed or removed.
// A broken config keeps the defaults; the error is available as sc.cfgErr.
func (sc *scanner) refreshConfig() {
	stamp := ""
	for _, p := range []string{userConfigPath(), findConfig(sc.root)} {
		if p == "" {
			continue
		}
		if st, err := os.Stat(p); err == nil {
			stamp += p + "|" + mtimeString(st.ModTime()) + "|" + strconv.FormatInt(st.Size(), 10) + ";"
		}
	}
	sc.mu.Lock()
	same := stamp == sc.cfgStamp
	sc.mu.Unlock()
	if same {
		return
	}
	lc, err := loadLintConfig(sc.root)
	sc.mu.Lock()
	sc.lc, sc.cfgErr, sc.cfgStamp = lc, err, stamp
	sc.lintCache = map[detectKey]lintResult{}
	sc.mu.Unlock()
}

func mtimeString(t time.Time) string { return strconv.FormatInt(t.UnixNano(), 10) }

// isText reports whether a file with an unknown extension looks like text: no NUL byte and valid UTF-8 in its first 8 KB.
func (sc *scanner) isText(full string, info fs.FileInfo) bool {
	key := detectKey{full, info.ModTime().UnixNano(), info.Size()}
	sc.mu.Lock()
	k, ok := sc.cache[key]
	sc.mu.Unlock()
	if ok {
		return k == "text"
	}
	res := "binary"
	if f, err := os.Open(full); err == nil {
		buf, _ := io.ReadAll(io.LimitReader(f, 8192))
		f.Close()
		if len(buf) == 8192 {
			buf = buf[:len(buf)-3] // may end inside a multi-byte character
		}
		if !bytes.Contains(buf, []byte{0}) && utf8.Valid(buf) {
			res = "text"
		}
	}
	sc.mu.Lock()
	if len(sc.cache) > 5000 {
		sc.cache = map[detectKey]string{}
	}
	sc.cache[key] = res
	sc.mu.Unlock()
	return res == "text"
}

// detect decides whether a yaml/json file is an OpenAPI/Swagger or AsyncAPI document.
func (sc *scanner) detect(full string, info fs.FileInfo) string {
	key := detectKey{full, info.ModTime().UnixNano(), info.Size()}
	sc.mu.Lock()
	if k, ok := sc.cache[key]; ok {
		sc.mu.Unlock()
		return k
	}
	sc.mu.Unlock()

	kind := "data"
	if f, err := os.Open(full); err == nil {
		buf, _ := io.ReadAll(io.LimitReader(f, 8192))
		f.Close()
		if asyncapiRe.Match(buf) {
			kind = "asyncapi"
		} else if openapiRe.Match(buf) {
			kind = "openapi"
		} else if jsonschemaRe.Match(buf) || strings.HasSuffix(strings.ToLower(full), ".schema.json") {
			kind = "jsonschema"
		}
	}
	sc.mu.Lock()
	if len(sc.cache) > 5000 {
		sc.cache = map[detectKey]string{}
	}
	sc.cache[key] = kind
	sc.mu.Unlock()
	return kind
}

// lint analyses a Markdown file; the content analysis is cached per file
// version, link targets are re-checked on every call because other files change.
func (sc *scanner) lint(full, rel string, info fs.FileInfo) (string, []Issue, docStats) {
	key := detectKey{full, info.ModTime().UnixNano(), info.Size()}
	sc.mu.Lock()
	res, ok := sc.lintCache[key]
	lc := sc.lc
	sc.mu.Unlock()
	if lc.ignored(rel) {
		return res.status, nil, docStats{res.tasks, res.words}
	}
	if !ok {
		if info.Size() <= maxFileSize {
			if b, err := os.ReadFile(full); err == nil {
				res = lintMarkdown(string(b), lc.placeholders)
			}
		}
		sc.mu.Lock()
		if len(sc.lintCache) > 5000 {
			sc.lintCache = map[detectKey]lintResult{}
		}
		if sc.lc == lc { // not replaced by a config reload meanwhile
			sc.lintCache[key] = res
		}
		sc.mu.Unlock()
	}
	issues := append([]Issue{}, res.issues...)
	if !lc.disabled["broken-link"] {
		issues = append(issues, brokenLinks(sc.root, rel, res.links)...)
	}
	if len(lc.statuses) > 0 && res.status != "" && !lc.statusAllowed(res.status) {
		issues = append(issues, Issue{res.statusLine, "unknown-status", "Unknown status: " + res.status + " (allowed: " + strings.Join(lc.statuses, ", ") + ")"})
	}
	for _, rule := range lc.require {
		if !rule.glob.MatchString(filepath.ToSlash(rel)) {
			continue
		}
		for _, sec := range rule.sections {
			if !contains(res.headings, strings.ToLower(strings.TrimSpace(sec))) {
				issues = append(issues, Issue{1, "missing-section", "Missing section: " + sec})
			}
		}
	}
	kept := issues[:0]
	for _, is := range issues {
		if !lc.disabled[is.Rule] {
			kept = append(kept, is)
		}
	}
	issues = kept
	sort.SliceStable(issues, func(i, j int) bool { return issues[i].Line < issues[j].Line })
	return res.status, issues, docStats{res.tasks, res.words}
}

// fileRefs returns the relative file targets of the $refs in a YAML/JSON file
// (without the #fragment), cached per file version.
func (sc *scanner) fileRefs(full string, info fs.FileInfo) []string {
	key := detectKey{full, info.ModTime().UnixNano(), info.Size()}
	sc.mu.Lock()
	refs, ok := sc.refCache[key]
	sc.mu.Unlock()
	if ok {
		return refs
	}
	if info.Size() <= maxFileSize {
		if b, err := os.ReadFile(full); err == nil {
			for _, m := range refRe.FindAllSubmatch(b, -1) {
				t := string(m[1])
				if t == "" || strings.HasPrefix(t, "/") || strings.Contains(t, "://") {
					continue
				}
				refs = append(refs, t)
			}
		}
	}
	sc.mu.Lock()
	if len(sc.refCache) > 5000 {
		sc.refCache = map[detectKey][]string{}
	}
	sc.refCache[key] = refs
	sc.mu.Unlock()
	return refs
}

// addFragments lists the YAML/JSON files that OpenAPI/AsyncAPI documents (and the
// fragments themselves) refer to with a relative $ref, so split specs can be browsed
// and edited. They are listed as kind "data", like with --include-data.
func (sc *scanner) addFragments(out []FileInfo, infos map[string]fs.FileInfo, lc *lintConfig) []FileInfo {
	listed := map[string]bool{}
	var queue []string
	for _, f := range out {
		listed[f.Path] = true
		if f.Kind == "openapi" || f.Kind == "asyncapi" || f.Kind == "jsonschema" {
			queue = append(queue, f.Path)
		}
	}
	for len(queue) > 0 {
		p := queue[0]
		queue = queue[1:]
		info, ok := infos[p]
		if !ok {
			continue
		}
		for _, t := range sc.fileRefs(filepath.Join(sc.root, filepath.FromSlash(p)), info) {
			q := path.Join(path.Dir(p), unescapeLink(t))
			fi, ok := infos[q]
			if !ok || listed[q] || q == ".." || strings.HasPrefix(q, "../") {
				continue
			}
			listed[q] = true
			out = append(out, FileInfo{Path: q, Kind: "data", Size: fi.Size(), Mtime: mtimeString(fi.ModTime()), Group: lc.groupOf(q)})
			queue = append(queue, q)
		}
	}
	return out
}

func (sc *scanner) scan() ([]FileInfo, error) {
	sc.refreshConfig()
	sc.mu.Lock()
	lc := sc.lc
	sc.mu.Unlock()
	var out []FileInfo
	infos := map[string]fs.FileInfo{} // every YAML/JSON file, to find the referenced fragments
	err := filepath.WalkDir(sc.root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if d != nil && d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if p != sc.root && skipDir(d.Name(), sc.includeHidden) {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		kind := kindByExt(d.Name())
		if kind == "" && !sc.all {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if kind == "" {
			if info.Size() > maxFileSize || !sc.isText(p, info) {
				return nil
			}
			kind = "data"
		} else if kind == "data" {
			kind = sc.detect(p, info)
		}
		rel, err := filepath.Rel(sc.root, p)
		if err != nil {
			return nil
		}
		if kind == "data" || kind == "openapi" || kind == "asyncapi" || kind == "jsonschema" {
			infos[filepath.ToSlash(rel)] = info
		}
		if kind == "data" && !sc.includeData {
			return nil
		}
		fi := FileInfo{
			Path:  filepath.ToSlash(rel),
			Kind:  kind,
			Size:  info.Size(),
			Mtime: mtimeString(info.ModTime()),
			Group: lc.groupOf(rel),
		}
		if kind == "markdown" {
			var issues []Issue
			var st docStats
			fi.Status, issues, st = sc.lint(p, rel, info)
			fi.Lint = len(issues)
			fi.Tasks, fi.TasksDone, fi.Words = st.tasks.total, st.tasks.done, st.words
		}
		out = append(out, fi)
		if len(out) >= maxFiles {
			return errTooMany
		}
		return nil
	})
	if err != nil && !errors.Is(err, errTooMany) {
		return nil, err
	}
	if !sc.includeData {
		out = sc.addFragments(out, infos, lc)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

// ---- change notification (polling, no external dependencies) ----

type hub struct {
	mu   sync.Mutex
	subs map[chan string]struct{}
}

func newHub() *hub { return &hub{subs: map[chan string]struct{}{}} }

func (h *hub) subscribe() chan string {
	ch := make(chan string, 32)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	return ch
}

func (h *hub) unsubscribe(ch chan string) {
	h.mu.Lock()
	delete(h.subs, ch)
	h.mu.Unlock()
}

func (h *hub) publish(msg string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- msg:
		default: // slow consumer: drop, client re-syncs on reconnect
		}
	}
}

type changeEvent struct {
	Type  string `json:"type"`
	Path  string `json:"path"`
	Op    string `json:"op"` // added | modified | removed
	Mtime string `json:"mtime,omitempty"`
}

func snapshot(files []FileInfo) map[string]FileInfo {
	m := make(map[string]FileInfo, len(files))
	for _, f := range files {
		m[f.Path] = f
	}
	return m
}

// watch polls the tree and publishes change events. Polling keeps the binary
// dependency-free and behaves the same on network drives and in containers.
func (s *Server) watch(ctx context.Context) {
	files, _ := s.sc.scan()
	prev := snapshot(files)
	t := time.NewTicker(1500 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		files, err := s.sc.scan()
		if err != nil {
			continue
		}
		cur := snapshot(files)
		emit := func(path, op, mtime string) {
			b, _ := json.Marshal(changeEvent{Type: "change", Path: path, Op: op, Mtime: mtime})
			s.hub.publish(string(b))
		}
		for p, f := range cur {
			old, ok := prev[p]
			switch {
			case !ok:
				emit(p, "added", f.Mtime)
			case old.Mtime != f.Mtime || old.Size != f.Size:
				emit(p, "modified", f.Mtime)
			}
		}
		for p := range prev {
			if _, ok := cur[p]; !ok {
				emit(p, "removed", "")
			}
		}
		prev = cur
	}
}

// statusConfig returns the configured statuses and the aliases of the
// built-in statuses for the UI.
func (sc *scanner) statusConfig() ([]string, map[string]string) {
	sc.refreshConfig()
	sc.mu.Lock()
	defer sc.mu.Unlock()
	al := map[string]string{}
	for k, v := range sc.lc.aliases {
		al[k] = v
	}
	return append([]string{}, sc.lc.statuses...), al
}
