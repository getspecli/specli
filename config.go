package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// configNames are the project config files looked up in the served directory.
var configNames = []string{".specli.yml", ".specli.yaml"}

// lintRules are the rule names that can be disabled in the config.
var lintRules = []string{"placeholder", "empty-section", "broken-link", "missing-section", "unknown-status"}

var defaultPlaceholders = []string{"TODO", "TBD", "FIXME", "XXX", "lorem ipsum"}

// userConfigPath is ~/.specli/config.yaml (%USERPROFILE%\\.specli\\config.yaml on
// Windows); it holds personal defaults that every project inherits.
func userConfigPath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".specli", "config.yaml")
}

// lintConfig is the merged configuration. It is read from ~/.specli/config.yaml
// and then from .specli.yml in the served folder (which wins):
//
//	statuses: [draft, review, approved]   # allowed "status:" values, other values are flagged
//	status-aliases:                       # other wordings that get a built-in status colour
//	  draft: [wip, entwurf]
//	  approved: [done]
//	lint:
//	  disable: [empty-section]
//	  placeholders: [TODO, TBD, "<fill in>"]   # replaces the default words
//	  extra-placeholders: [WIP, "??"]          # adds to the words
//	  ignore: ["archive/**"]
//	  require-sections:
//	    "specs/**": [Goal, Acceptance Criteria]
//	plantuml-tidy-layout: true            # user config only: right-angle edges and more spacing in PlantUML (Settings)
//	groups:                               # labelled sets of files, shown as sections above the tree
//	  context: ["AGENTS.md", ".kiro/steering/**"]   # replaces the built-in list of that name
//	  adr: ["decisions/**"]
type lintConfig struct {
	disabled     map[string]bool
	words        []string
	extraWords   []string
	placeholders *regexp.Regexp
	statuses     []string          // lower case; empty accepts any status
	aliases      map[string]string // alias -> built-in status it looks like
	ignore       []*regexp.Regexp
	require      []requireRule
	groups       []fileGroup // checked in order, the first match wins
}

// fileGroup is a named set of files, e.g. the always-on context of an AI agent
// (AGENTS.md, a constitution, steering files) as opposed to the specs of a feature.
type fileGroup struct {
	name  string
	globs []*regexp.Regexp
}

// defaultGroupGlobs are the files agent tools read for every task. They are shown
// as the "context" group unless the config defines its own list for that name.
var defaultGroupGlobs = map[string][]string{
	"context": {
		"**/AGENTS.md", "**/CLAUDE.md", "**/GEMINI.md", "**/constitution.md",
		".kiro/steering/**", ".specify/memory/**", ".claude/**", ".cursor/**",
		".github/copilot-instructions.md", ".github/instructions/**",
	},
}

type requireRule struct {
	glob     *regexp.Regexp
	sections []string
}

func defaultLintConfig() *lintConfig {
	lc := &lintConfig{disabled: map[string]bool{}, words: defaultPlaceholders}
	lc.placeholders = placeholderRe(lc.words)
	for name, globs := range defaultGroupGlobs {
		g := fileGroup{name: name}
		for _, p := range globs {
			re, _ := globRe(p)
			g.globs = append(g.globs, re)
		}
		lc.groups = append(lc.groups, g)
	}
	return lc
}

func placeholderRe(words []string) *regexp.Regexp {
	var parts []string
	for _, w := range words {
		if w == "" {
			continue
		}
		p := regexp.QuoteMeta(w)
		if isWordChar(w[0]) {
			p = `\b` + p
		}
		if isWordChar(w[len(w)-1]) {
			p += `\b`
		}
		parts = append(parts, p)
	}
	if len(parts) == 0 {
		return nil
	}
	return regexp.MustCompile(`(?i)` + strings.Join(parts, "|"))
}

func isWordChar(c byte) bool {
	return c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z'
}

// globRe converts a glob ("*" within a folder, "**" across folders, "?") to a
// regexp that matches slash separated paths relative to the root.
func globRe(glob string) (*regexp.Regexp, error) {
	glob = strings.TrimPrefix(filepath.ToSlash(glob), "./")
	var b strings.Builder
	b.WriteString("^")
	for i := 0; i < len(glob); i++ {
		switch c := glob[i]; {
		case c == '*' && i+1 < len(glob) && glob[i+1] == '*':
			i++
			if i+1 < len(glob) && glob[i+1] == '/' {
				i++
				b.WriteString(`(?:.*/)?`)
			} else {
				b.WriteString(`.*`)
			}
		case c == '*':
			b.WriteString(`[^/]*`)
		case c == '?':
			b.WriteString(`[^/]`)
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	b.WriteString("$")
	return regexp.Compile(b.String())
}

// findConfig returns the path of the config file in root, or "".
func findConfig(root string) string {
	for _, n := range configNames {
		p := filepath.Join(root, n)
		if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() {
			return p
		}
	}
	return ""
}

// loadLintConfig reads the user config and then the project config on top of
// it; missing files give the defaults. On an error the defaults are returned.
func loadLintConfig(root string) (*lintConfig, error) {
	lc := defaultLintConfig()
	files := []string{userConfigPath(), findConfig(root)}
	names := []string{".specli/config.yaml", ""}
	for i, p := range files {
		if p == "" {
			continue
		}
		b, err := os.ReadFile(p)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return defaultLintConfig(), err
		}
		name := names[i]
		if name == "" {
			name = filepath.Base(p)
		}
		if err := applyLintConfig(lc, string(b)); err != nil {
			return defaultLintConfig(), fmt.Errorf("%s: %w", name, err)
		}
	}
	return lc, nil
}

func parseLintConfig(src string) (*lintConfig, error) {
	lc := defaultLintConfig()
	if err := applyLintConfig(lc, src); err != nil {
		return nil, err
	}
	return lc, nil
}

// applyLintConfig layers one config file onto lc.
func applyLintConfig(lc *lintConfig, src string) error {
	tree, err := miniYAML(src)
	if err != nil {
		return err
	}
	for key, v := range tree {
		switch key {
		case "statuses":
			if err := applyStatuses(lc, v); err != nil {
				return err
			}
			continue
		case "status-aliases":
			if err := applyAliases(lc, v); err != nil {
				return err
			}
			continue
		case "groups":
			if err := applyGroups(lc, v); err != nil {
				return err
			}
			continue
		case tidyKey:
			// a UI preference of the user config, read by /api/info
			if s, _ := v.(string); !strings.EqualFold(s, "true") && !strings.EqualFold(s, "false") {
				return fmt.Errorf("%s must be true or false", tidyKey)
			}
			continue
		case "lint":
		default:
			return fmt.Errorf("unknown key %q (supported: statuses, status-aliases, groups, lint, %s)", key, tidyKey)
		}
		sec, ok := v.(map[string]any)
		if !ok && v != nil {
			return fmt.Errorf("lint must be a mapping")
		}
		for k, val := range sec {
			switch k {
			case "disable":
				for _, r := range asList(val) {
					if !contains(lintRules, r) {
						return fmt.Errorf("lint.disable: unknown rule %q (rules: %s)", r, strings.Join(lintRules, ", "))
					}
					lc.disabled[r] = true
				}
			case "placeholders":
				lc.words = asList(val)
			case "extra-placeholders":
				lc.extraWords = append(lc.extraWords, asList(val)...)
			case "ignore":
				for _, g := range asList(val) {
					re, err := globRe(g)
					if err != nil {
						return fmt.Errorf("lint.ignore: bad pattern %q", g)
					}
					lc.ignore = append(lc.ignore, re)
				}
			case "require-sections":
				m, ok := val.(map[string]any)
				if !ok && val != nil {
					return fmt.Errorf("lint.require-sections must map a path pattern to a list of headings")
				}
				for g, secs := range m {
					re, err := globRe(g)
					if err != nil {
						return fmt.Errorf("lint.require-sections: bad pattern %q", g)
					}
					lc.require = append(lc.require, requireRule{re, asList(secs)})
				}
			default:
				return fmt.Errorf("unknown key lint.%s", k)
			}
		}
	}
	lc.placeholders = placeholderRe(append(append([]string{}, lc.words...), lc.extraWords...))
	return nil
}

// applyGroups reads "name: [glob, ...]". A name that already exists (the built-in
// "context" or one from the user config) is replaced; an empty list removes it.
func applyGroups(lc *lintConfig, v any) error {
	m, ok := v.(map[string]any)
	if !ok && v != nil {
		return fmt.Errorf("groups must map a group name to a list of path patterns")
	}
	names := make([]string, 0, len(m))
	for k := range m {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, raw := range names {
		name := strings.ToLower(strings.TrimSpace(raw))
		if name == "" || strings.ContainsAny(name, "\"\n:") {
			return fmt.Errorf("groups: bad group name %q", raw)
		}
		g := fileGroup{name: name}
		for _, p := range asList(m[raw]) {
			re, err := globRe(p)
			if err != nil {
				return fmt.Errorf("groups.%s: bad pattern %q", name, p)
			}
			g.globs = append(g.globs, re)
		}
		kept := lc.groups[:0:0]
		replaced := false
		for _, old := range lc.groups {
			if old.name == name {
				replaced = true
				if len(g.globs) > 0 {
					kept = append(kept, g)
				}
				continue
			}
			kept = append(kept, old)
		}
		if !replaced && len(g.globs) > 0 {
			kept = append(kept, g)
		}
		lc.groups = kept
	}
	return nil
}

// groupOf returns the name of the first group a file belongs to, or "".
func (lc *lintConfig) groupOf(rel string) string {
	rel = filepath.ToSlash(rel)
	for _, g := range lc.groups {
		for _, re := range g.globs {
			if re.MatchString(rel) {
				return g.name
			}
		}
	}
	return ""
}

// builtinStatuses are the statuses that have a colour; aliases borrow it.
var builtinStatuses = []string{"draft", "review", "approved", "stale", "archived"}

// applyStatuses reads the list of allowed statuses.
func applyStatuses(lc *lintConfig, v any) error {
	if _, ok := v.(map[string]any); ok {
		return fmt.Errorf("statuses must be a list; use status-aliases to colour other wordings")
	}
	lc.statuses = nil
	for _, st := range asList(v) {
		if st = strings.ToLower(strings.TrimSpace(st)); st != "" {
			lc.statuses = append(lc.statuses, st)
		}
	}
	return nil
}

// applyAliases reads "built-in status: [alias, ...]".
func applyAliases(lc *lintConfig, v any) error {
	m, ok := v.(map[string]any)
	if !ok && v != nil {
		return fmt.Errorf("status-aliases must map a status (%s) to a list of wordings", strings.Join(builtinStatuses, ", "))
	}
	lc.aliases = map[string]string{}
	for k, val := range m {
		k = strings.ToLower(strings.TrimSpace(k))
		if !contains(builtinStatuses, k) {
			return fmt.Errorf("status-aliases: unknown status %q (use %s)", k, strings.Join(builtinStatuses, ", "))
		}
		for _, a := range asList(val) {
			if a = strings.ToLower(strings.TrimSpace(a)); a != "" {
				lc.aliases[a] = k
			}
		}
	}
	return nil
}

// statusAllowed reports whether a status is configured, either directly or as an alias.
func (lc *lintConfig) statusAllowed(st string) bool {
	_, alias := lc.aliases[st]
	return contains(lc.statuses, st) || alias
}

func asList(v any) []string {
	switch t := v.(type) {
	case []string:
		return t
	case string:
		return []string{t}
	}
	return nil
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func (lc *lintConfig) ignored(rel string) bool {
	rel = filepath.ToSlash(rel)
	for _, re := range lc.ignore {
		if re.MatchString(rel) {
			return true
		}
	}
	return false
}

// ---- a tiny YAML subset: mappings, lists of scalars, [a, b] lists, quotes, comments ----

type yline struct {
	indent int
	text   string
}

func miniYAML(src string) (map[string]any, error) {
	var ls []yline
	for n, raw := range strings.Split(strings.ReplaceAll(src, "\r\n", "\n"), "\n") {
		t := strings.TrimRight(stripYComment(raw), " \t")
		if strings.TrimSpace(t) == "" {
			continue
		}
		lead := t[:len(t)-len(strings.TrimLeft(t, " \t"))]
		if strings.Contains(lead, "\t") {
			return nil, fmt.Errorf("line %d: use spaces, not tabs, for indentation", n+1)
		}
		ls = append(ls, yline{len(lead), strings.TrimSpace(t)})
	}
	if len(ls) == 0 {
		return map[string]any{}, nil
	}
	pos := 0
	v, err := parseYBlock(ls, &pos, ls[0].indent)
	if err != nil {
		return nil, err
	}
	if pos < len(ls) {
		return nil, fmt.Errorf("unexpected indentation near %q", ls[pos].text)
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("expected a mapping at the top level")
	}
	return m, nil
}

func stripYComment(s string) string {
	var q byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case q != 0:
			if c == q {
				q = 0
			}
		case c == '"' || c == '\'':
			q = c
		case c == '#' && (i == 0 || s[i-1] == ' ' || s[i-1] == '\t'):
			return s[:i]
		}
	}
	return s
}

func isYItem(t string) bool { return t == "-" || strings.HasPrefix(t, "- ") }

func parseYBlock(ls []yline, pos *int, indent int) (any, error) {
	if *pos >= len(ls) {
		return nil, nil
	}
	if isYItem(ls[*pos].text) {
		var list []string
		for *pos < len(ls) && ls[*pos].indent == indent && isYItem(ls[*pos].text) {
			list = append(list, yScalar(strings.TrimSpace(ls[*pos].text[1:])))
			*pos++
		}
		return list, nil
	}
	m := map[string]any{}
	for *pos < len(ls) && ls[*pos].indent == indent {
		l := ls[*pos]
		if isYItem(l.text) {
			return nil, fmt.Errorf("unexpected list item %q", l.text)
		}
		key, rest, ok := ySplit(l.text)
		if !ok {
			return nil, fmt.Errorf("expected \"key: value\", got %q", l.text)
		}
		*pos++
		if rest != "" {
			m[key] = yValue(rest)
			continue
		}
		if *pos < len(ls) && (ls[*pos].indent > indent || ls[*pos].indent == indent && isYItem(ls[*pos].text)) {
			child, err := parseYBlock(ls, pos, ls[*pos].indent)
			if err != nil {
				return nil, err
			}
			m[key] = child
		} else {
			m[key] = nil
		}
	}
	return m, nil
}

// ySplit splits "key: value" where key may be quoted.
func ySplit(t string) (key, rest string, ok bool) {
	if t[0] == '"' || t[0] == '\'' {
		end := strings.IndexByte(t[1:], t[0])
		if end < 0 {
			return "", "", false
		}
		key, t = t[1:end+1], strings.TrimSpace(t[end+2:])
		if !strings.HasPrefix(t, ":") {
			return "", "", false
		}
		return key, strings.TrimSpace(t[1:]), true
	}
	if strings.HasSuffix(t, ":") {
		return strings.TrimSpace(t[:len(t)-1]), "", true
	}
	i := strings.Index(t, ": ")
	if i < 0 {
		return "", "", false
	}
	return strings.TrimSpace(t[:i]), strings.TrimSpace(t[i+2:]), true
}

func yValue(s string) any {
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		var out []string
		var cur strings.Builder
		var q byte
		flush := func() {
			if v := strings.TrimSpace(cur.String()); v != "" {
				out = append(out, yScalar(v))
			}
			cur.Reset()
		}
		for i := 1; i < len(s)-1; i++ {
			c := s[i]
			switch {
			case q != 0:
				if c == q {
					q = 0
				}
				cur.WriteByte(c)
			case c == '"' || c == '\'':
				q = c
				cur.WriteByte(c)
			case c == ',':
				flush()
			default:
				cur.WriteByte(c)
			}
		}
		flush()
		return out
	}
	return yScalar(s)
}

func yScalar(s string) string {
	if len(s) >= 2 && (s[0] == '"' || s[0] == '\'') && s[len(s)-1] == s[0] {
		return s[1 : len(s)-1]
	}
	return s
}
