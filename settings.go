package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
)

// settingsView is what the settings dialog edits: a form over a subset of the
// user config. Other keys in the file are kept when saving.
type settingsView struct {
	Path                string              `json:"path,omitempty"`
	Builtin             []string            `json:"builtin"`
	Aliases             map[string][]string `json:"aliases"`
	Allowed             []string            `json:"allowed"`
	ExtraPlaceholders   []string            `json:"extraPlaceholders"`
	DefaultPlaceholders []string            `json:"defaultPlaceholders"`
	PlantumlTidy        bool                `json:"plantumlTidy"`
}

// tidyKey is the user-config key of the opt-in PlantUML layout tweak (the
// browser adds right-angle edges and more spacing to @startuml diagrams).
const tidyKey = "plantuml-tidy-layout"

func tidyFromTree(tree map[string]any) bool {
	s, _ := tree[tidyKey].(string)
	return strings.EqualFold(s, "true")
}

// userPlantumlTidy reads the setting from the user config (false when unset or unreadable).
func userPlantumlTidy() bool {
	path := userConfigPath()
	if path == "" {
		return false
	}
	tree, err := readUserTree(path)
	return err == nil && tidyFromTree(tree)
}

func readUserTree(path string) (map[string]any, error) {
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return map[string]any{}, nil
	}
	if err != nil {
		return nil, err
	}
	return miniYAML(string(b))
}

func listOf(v any) []string {
	out := asList(v)
	if out == nil {
		out = []string{}
	}
	return out
}

func settingsFromTree(path string, tree map[string]any) settingsView {
	v := settingsView{Path: path, Builtin: builtinStatuses, Aliases: map[string][]string{}, DefaultPlaceholders: defaultPlaceholders}
	v.PlantumlTidy = tidyFromTree(tree)
	v.Allowed = listOf(tree["statuses"])
	if m, ok := tree["status-aliases"].(map[string]any); ok {
		for k, val := range m {
			v.Aliases[k] = listOf(val)
		}
	}
	for _, b := range builtinStatuses {
		if v.Aliases[b] == nil {
			v.Aliases[b] = []string{}
		}
	}
	if lint, ok := tree["lint"].(map[string]any); ok {
		v.ExtraPlaceholders = listOf(lint["extra-placeholders"])
	} else {
		v.ExtraPlaceholders = []string{}
	}
	return v
}

func cleanWords(in []string, lower bool) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, w := range in {
		w = strings.TrimSpace(w)
		if lower {
			w = strings.ToLower(w)
		}
		if w != "" && !seen[w] {
			seen[w] = true
			out = append(out, w)
		}
	}
	return out
}

// applySettings merges the form values into the config tree.
func applySettings(tree map[string]any, in settingsView) error {
	aliases := map[string]any{}
	owner := map[string]string{}
	for _, b := range builtinStatuses {
		list := cleanWords(in.Aliases[b], true)
		for _, a := range list {
			if contains(builtinStatuses, a) {
				return fmt.Errorf("%q is already a built-in status", a)
			}
			if o, dup := owner[a]; dup {
				return fmt.Errorf("alias %q is used for both %s and %s", a, o, b)
			}
			owner[a] = b
		}
		if len(list) > 0 {
			aliases[b] = list
		}
	}
	for k := range in.Aliases {
		if !contains(builtinStatuses, k) {
			return fmt.Errorf("unknown status %q", k)
		}
	}
	setOrDelete := func(m map[string]any, key string, val any, empty bool) {
		if empty {
			delete(m, key)
		} else {
			m[key] = val
		}
	}
	allowed := cleanWords(in.Allowed, true)
	setOrDelete(tree, tidyKey, "true", !in.PlantumlTidy)
	setOrDelete(tree, "statuses", allowed, len(allowed) == 0)
	setOrDelete(tree, "status-aliases", aliases, len(aliases) == 0)
	lint, _ := tree["lint"].(map[string]any)
	if lint == nil {
		lint = map[string]any{}
	}
	extra := cleanWords(in.ExtraPlaceholders, false)
	setOrDelete(lint, "extra-placeholders", extra, len(extra) == 0)
	setOrDelete(tree, "lint", lint, len(lint) == 0)
	return nil
}

var yamlPlainRe = regexp.MustCompile(`^[A-Za-z0-9_./-]+$`)

// yamlStr quotes a scalar for the mini YAML dialect (quotes are not escaped).
func yamlStr(s string) (string, error) {
	switch {
	case yamlPlainRe.MatchString(s):
		return s, nil
	case !strings.Contains(s, `"`):
		return `"` + s + `"`, nil
	case !strings.Contains(s, "'"):
		return "'" + s + "'", nil
	}
	return "", fmt.Errorf("cannot store %q (contains both kinds of quotes)", s)
}

func yamlFlow(list []string) (string, error) {
	parts := make([]string, len(list))
	for i, s := range list {
		q, err := yamlStr(s)
		if err != nil {
			return "", err
		}
		parts[i] = q
	}
	return "[" + strings.Join(parts, ", ") + "]", nil
}

// writeYAMLMap serializes the subset miniYAML can read; known keys come first.
func writeYAMLMap(b *strings.Builder, m map[string]any, indent int, first []string) error {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		ri, rj := indexOf(first, keys[i]), indexOf(first, keys[j])
		if ri != rj {
			return ri < rj
		}
		return keys[i] < keys[j]
	})
	pad := strings.Repeat("  ", indent)
	for _, k := range keys {
		qk, err := yamlStr(k)
		if err != nil {
			return err
		}
		switch v := m[k].(type) {
		case map[string]any:
			b.WriteString(pad + qk + ":\n")
			if err := writeYAMLMap(b, v, indent+1, []string{"disable", "placeholders", "extra-placeholders"}); err != nil {
				return err
			}
		case []string:
			f, err := yamlFlow(v)
			if err != nil {
				return err
			}
			b.WriteString(pad + qk + ": " + f + "\n")
		case string:
			q, err := yamlStr(v)
			if err != nil {
				return err
			}
			b.WriteString(pad + qk + ": " + q + "\n")
		default:
			b.WriteString(pad + qk + ":\n")
		}
	}
	return nil
}

func indexOf(list []string, s string) int {
	for i, v := range list {
		if v == s {
			return i
		}
	}
	return len(list)
}

// handleConfig serves the settings form for the user config
// (~/.specli/config.yaml). It is only offered when bound to loopback and
// saving is refused in read-only mode.
func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	path := userConfigPath()
	if path == "" || !isLoopback(s.cfg.host) {
		httpErr(w, 403, "settings are not available")
		return
	}
	tree, err := readUserTree(path)
	if err != nil {
		httpErr(w, 500, "cannot read "+path+": "+err.Error())
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, 200, settingsFromTree(path, tree))
	case http.MethodPost:
		if s.cfg.readonly {
			httpErr(w, 403, "server is read-only")
			return
		}
		if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			httpErr(w, 415, "expected application/json")
			return
		}
		var in settingsView
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&in); err != nil {
			httpErr(w, 400, "invalid body: "+err.Error())
			return
		}
		if err := applySettings(tree, in); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
		var b strings.Builder
		if err := writeYAMLMap(&b, tree, 0, []string{"statuses", "status-aliases", "lint"}); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
		if err := applyLintConfig(defaultLintConfig(), b.String()); err != nil {
			httpErr(w, 400, err.Error())
			return
		}
		if err := writeFileAtomic(path, []byte(b.String()), 0o600); err != nil {
			httpErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, settingsFromTree(path, tree))
	default:
		httpErr(w, 405, "method not allowed")
	}
}
