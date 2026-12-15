package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// GitStatus is what /api/git reports. Reading it, like listing branches and diffing,
// changes nothing in the repository; only commit does.
type GitStatus struct {
	Available bool              `json:"available"`        // a git executable was found
	Repo      bool              `json:"repo"`             // the served directory is inside a work tree
	Branch    string            `json:"branch,omitempty"` // "(detached)" when HEAD is detached
	Upstream  string            `json:"upstream,omitempty"`
	Ahead     int               `json:"ahead"`
	Behind    int               `json:"behind"`
	Changed   int               `json:"changed"`
	Files     map[string]string `json:"files,omitempty"` // root-relative path -> M, A, D, R, U (conflict) or ? (untracked)
	orig      map[string]string // renamed path -> original path (root-relative)
}

type gitProbe struct {
	root    string
	enabled bool
	bin     string // "" until looked up / when git is missing

	mu     sync.Mutex
	cached GitStatus
	at     time.Time
}

func newGitProbe(root string, enabled bool) *gitProbe {
	g := &gitProbe{root: root, enabled: enabled}
	if enabled {
		g.bin, _ = exec.LookPath("git")
	}
	return g
}

// status returns a short-lived cached result so bursts of UI refreshes do not
// spawn a git process each.
func (g *gitProbe) status() GitStatus {
	if g.bin == "" {
		return GitStatus{}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.at.IsZero() && time.Since(g.at) < time.Second {
		return g.cached
	}
	g.cached = g.query()
	g.at = time.Now()
	return g.cached
}

func (g *gitProbe) run(args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// fsmonitor and hooks-style config can execute programs named in a repo's
	// own .git/config, so switch fsmonitor off; optional locks are skipped so
	// we never block or interfere with the user's own git commands.
	full := append([]string{"-C", g.root, "-c", "core.fsmonitor=false", "-c", "core.quotepath=off"}, args...)
	cmd := exec.CommandContext(ctx, g.bin, full...)
	cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "LC_ALL=C", "GIT_TERMINAL_PROMPT=0")
	var out, errb bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errb
	if err := cmd.Run(); err != nil {
		if msg := strings.TrimSpace(errb.String() + out.String()); msg != "" {
			return nil, errors.New(msg)
		}
		return nil, err
	}
	return out.Bytes(), nil
}

func (g *gitProbe) query() GitStatus {
	st := GitStatus{Available: true}
	pre, err := g.run("rev-parse", "--is-inside-work-tree", "--show-prefix")
	if err != nil {
		return st // not a repository (or unsafe ownership): git is there, nothing to show
	}
	lines := strings.SplitN(string(pre), "\n", 3)
	if len(lines) < 1 || strings.TrimSpace(lines[0]) != "true" {
		return st
	}
	st.Repo = true
	prefix := ""
	if len(lines) > 1 {
		prefix = strings.TrimSpace(lines[1])
	}
	out, err := g.run("status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--", ".")
	if err != nil {
		return st
	}
	st.Files = map[string]string{}
	st.orig = map[string]string{}
	recs := strings.Split(string(out), "\x00")
	for i := 0; i < len(recs); i++ {
		r := recs[i]
		switch {
		case strings.HasPrefix(r, "# branch.head "):
			st.Branch = strings.TrimPrefix(r, "# branch.head ")
		case strings.HasPrefix(r, "# branch.upstream "):
			st.Upstream = strings.TrimPrefix(r, "# branch.upstream ")
		case strings.HasPrefix(r, "# branch.ab "):
			f := strings.Fields(strings.TrimPrefix(r, "# branch.ab "))
			if len(f) == 2 {
				st.Ahead, _ = strconv.Atoi(strings.TrimPrefix(f[0], "+"))
				st.Behind, _ = strconv.Atoi(strings.TrimPrefix(f[1], "-"))
			}
		case strings.HasPrefix(r, "1 "): // ordinary change: 8 fields before the path
			if f := strings.SplitN(r, " ", 9); len(f) == 9 {
				st.add(prefix, f[8], letter(f[1]))
			}
		case strings.HasPrefix(r, "2 "): // rename/copy: path, then the original path as the next record
			if f := strings.SplitN(r, " ", 10); len(f) == 10 {
				st.add(prefix, f[9], "R")
				if i+1 < len(recs) {
					st.orig[filepath.ToSlash(path.Clean(strings.TrimPrefix(f[9], prefix)))] = filepath.ToSlash(path.Clean(strings.TrimPrefix(recs[i+1], prefix)))
				}
			}
			i++
		case strings.HasPrefix(r, "u "): // unmerged
			if f := strings.SplitN(r, " ", 11); len(f) == 11 {
				st.add(prefix, f[10], "U")
			}
		case strings.HasPrefix(r, "? "):
			st.add(prefix, r[2:], "?")
		}
	}
	st.Changed = len(st.Files)
	return st
}

// letter picks the most telling of the two XY status characters.
func letter(xy string) string {
	for _, c := range []byte(xy) {
		switch c {
		case 'A', 'D', 'R', 'M', 'T':
			if c == 'T' {
				return "M"
			}
			return string(c)
		}
	}
	return "M"
}

func (st *GitStatus) add(prefix, p, kind string) {
	p = strings.TrimPrefix(p, prefix)
	st.Files[filepath.ToSlash(path.Clean(p))] = kind
}

// commit stages and commits exactly the given paths (root-relative). Every path
// must currently be reported as changed, so the API cannot be used to touch
// arbitrary files; other staged changes stay out of the commit.
func (g *gitProbe) commit(message string, paths []string) (string, error) {
	if g.bin == "" {
		return "", errors.New("git is not available")
	}
	message = strings.TrimSpace(message)
	if message == "" {
		return "", errors.New("commit message is empty")
	}
	if len(paths) == 0 {
		return "", errors.New("no files selected")
	}
	g.mu.Lock()
	g.at = time.Time{}
	g.mu.Unlock()
	st := g.status()
	if !st.Repo {
		return "", errors.New("not a git repository")
	}
	seen := map[string]bool{}
	var specs []string
	add := func(p string) {
		if !seen[p] {
			seen[p] = true
			specs = append(specs, p)
		}
	}
	for _, p := range paths {
		if _, ok := st.Files[p]; !ok {
			return "", fmt.Errorf("%s has no changes", p)
		}
		add(p)
		if o := st.orig[p]; o != "" {
			add(o)
		}
	}
	args := append([]string{"--literal-pathspecs", "add", "-A", "--"}, specs...)
	if _, err := g.run(args...); err != nil {
		return "", err
	}
	args = append([]string{"--literal-pathspecs", "commit", "-m", message, "--"}, specs...)
	out, err := g.run(args...)
	g.mu.Lock()
	g.at = time.Time{}
	g.mu.Unlock()
	if err != nil {
		return "", err
	}
	first, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
	return first, nil
}

// GitDiff is the change of one file against HEAD, as unified diff hunks.
type GitDiff struct {
	Path      string `json:"path"`
	Status    string `json:"status"` // M A D R ? U
	From      string `json:"from,omitempty"`
	Diff      string `json:"diff"` // unified diff starting at the first hunk header
	Added     int    `json:"added"`
	Removed   int    `json:"removed"`
	Binary    bool   `json:"binary,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	Error     string `json:"error,omitempty"`
}

const maxDiffBytes = 1 << 20

// diff returns the working tree change of one changed file (root-relative path).
// Like commit, it only answers for files git currently reports as changed.
// New files (untracked or added) are shown as all-added from their current content,
// which also covers repositories without a first commit. read loads such a file.
func (g *gitProbe) diff(rel string, read func(string) ([]byte, error)) (GitDiff, error) {
	return g.diffSince(rel, "", read)
}

// diffSince is diff against the merge base with the branch base (a ref from refs), or against HEAD when base is empty.
func (g *gitProbe) diffSince(rel, base string, read func(string) ([]byte, error)) (GitDiff, error) {
	st, err := g.freshStatus()
	if err != nil {
		return GitDiff{}, err
	}
	from := "HEAD"
	if base != "" {
		if from, st, err = g.changesSince(base, st); err != nil {
			return GitDiff{}, err
		}
	}
	kind, ok := st.Files[rel]
	if !ok {
		return GitDiff{}, fmt.Errorf("%s has no changes", rel)
	}
	return g.diffOne(from, st, rel, kind, read)
}

// Limits for diffAll: a review of a huge change set stays responsive.
const (
	maxReviewFiles = 300
	maxReviewBytes = 8 << 20
)

// GitReview is the change of every changed file, in path order.
type GitReview struct {
	Base    string    `json:"base,omitempty"` // the compared ref; empty means HEAD
	Files   []GitDiff `json:"files"`
	Added   int       `json:"added"`
	Removed int       `json:"removed"`
	Omitted int       `json:"omitted,omitempty"` // changed files left out because of the limits
}

// GitRef is a branch the working tree can be compared with.
type GitRef struct {
	Name   string `json:"name"`             // short name, e.g. main or origin/main
	Ref    string `json:"ref"`              // full ref name, what diffAll accepts as base
	Remote bool   `json:"remote,omitempty"` // a remote-tracking branch, as of the last fetch
}

// refs lists the local and remote-tracking branches, without the checked out one.
func (g *gitProbe) refs() ([]GitRef, error) {
	st, err := g.freshStatus()
	if err != nil {
		return nil, err
	}
	out, err := g.run("for-each-ref", "--format=%(refname)%00%(symref)", "refs/heads", "refs/remotes")
	if err != nil {
		return nil, err
	}
	refs := []GitRef{}
	for _, line := range strings.Split(string(out), "\n") {
		ref, symref, _ := strings.Cut(strings.TrimSpace(line), "\x00")
		if ref == "" || symref != "" || ref == "refs/heads/"+st.Branch { // symref: origin/HEAD
			continue
		}
		if name, ok := strings.CutPrefix(ref, "refs/heads/"); ok {
			refs = append(refs, GitRef{Name: name, Ref: ref})
		} else if name, ok := strings.CutPrefix(ref, "refs/remotes/"); ok {
			refs = append(refs, GitRef{Name: name, Ref: ref, Remote: true})
		}
	}
	return refs, nil
}

// changesSince lists what the working tree changed since it forked from base: like a
// merge request, but including uncommitted and untracked files. It returns the merge
// base commit and a status holding those files.
func (g *gitProbe) changesSince(base string, st GitStatus) (string, GitStatus, error) {
	refs, err := g.refs()
	if err != nil {
		return "", st, err
	}
	// only listed refs are accepted, so base can never be read as a git option or expression
	known := false
	for _, r := range refs {
		known = known || r.Ref == base
	}
	if !known {
		return "", st, errors.New("unknown branch")
	}
	out, err := g.run("merge-base", "HEAD", base)
	if err != nil {
		return "", st, errors.New("no common history with this branch")
	}
	from := strings.TrimSpace(string(out))
	out, err = g.run("diff", "--name-status", "-z", "-M", "--relative", "--no-ext-diff", from, "--", ".")
	if err != nil {
		return "", st, err
	}
	res := GitStatus{Files: map[string]string{}, orig: map[string]string{}}
	recs := strings.Split(string(out), "\x00")
	for i := 0; i+1 < len(recs); i += 2 {
		kind, p := recs[i], recs[i+1]
		switch {
		case kind == "":
			continue
		case kind[0] == 'R' && i+2 < len(recs): // R<score>, old path, new path
			i++
			res.orig[recs[i+1]] = p
			p = recs[i+1]
			res.Files[p] = "R"
		case kind[0] == 'T':
			res.Files[p] = "M"
		default:
			res.Files[p] = kind[:1]
		}
	}
	for p, kind := range st.Files {
		if _, ok := res.Files[p]; !ok && kind == "?" {
			res.Files[p] = kind
		}
	}
	return from, res, nil
}

// diffAll returns the diffs of all changed files with one status lookup. An empty base
// compares with HEAD, otherwise base is a ref listed by refs. Files beyond the
// limits are counted in Omitted; a file whose diff cannot be built is listed with Error.
func (g *gitProbe) diffAll(base string, read func(string) ([]byte, error)) (GitReview, error) {
	st, err := g.freshStatus()
	if err != nil {
		return GitReview{}, err
	}
	from := "HEAD"
	if base != "" {
		if from, st, err = g.changesSince(base, st); err != nil {
			return GitReview{}, err
		}
	}
	paths := make([]string, 0, len(st.Files))
	for p := range st.Files {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	rv := GitReview{Base: base, Files: []GitDiff{}}
	budget := maxReviewBytes
	for i, p := range paths {
		if i >= maxReviewFiles || budget <= 0 {
			rv.Omitted = len(paths) - i
			break
		}
		d, err := g.diffOne(from, st, p, st.Files[p], read)
		if err != nil {
			d.Path, d.Status, d.Error = p, st.Files[p], err.Error()
		}
		budget -= len(d.Diff)
		rv.Added += d.Added
		rv.Removed += d.Removed
		rv.Files = append(rv.Files, d)
	}
	return rv, nil
}

// freshStatus bypasses the status cache, so a diff never answers for stale state.
func (g *gitProbe) freshStatus() (GitStatus, error) {
	if g.bin == "" {
		return GitStatus{}, errors.New("git is not available")
	}
	g.mu.Lock()
	g.at = time.Time{}
	g.mu.Unlock()
	st := g.status()
	if !st.Repo {
		return st, errors.New("not a git repository")
	}
	return st, nil
}

func (g *gitProbe) diffOne(from string, st GitStatus, rel, kind string, read func(string) ([]byte, error)) (GitDiff, error) {
	d := GitDiff{Path: rel, Status: kind}
	switch kind {
	case "?", "A":
		b, err := read(rel)
		if err != nil {
			return d, err
		}
		d.Diff, d.Binary, d.Truncated = allAdded(b)
	default:
		specs := []string{rel}
		if o := st.orig[rel]; o != "" {
			d.From = o
			specs = append(specs, o)
		}
		args := append([]string{"--literal-pathspecs", "diff", from, "--no-color", "--no-ext-diff", "--no-textconv", "-M", "-U3", "--"}, specs...)
		out, err := g.run(args...)
		if err != nil {
			return d, err
		}
		text := string(out)
		if i := strings.Index(text, "\n@@ "); i >= 0 {
			text = text[i+1:]
		} else if strings.HasPrefix(text, "@@ ") {
			// already starts at the hunk
		} else {
			d.Binary = strings.Contains(text, "Binary files") || strings.Contains(text, "GIT binary patch")
			text = ""
		}
		if len(text) > maxDiffBytes {
			text = text[:maxDiffBytes]
			if i := strings.LastIndex(text, "\n"); i > 0 {
				text = text[:i+1]
			}
			d.Truncated = true
		}
		d.Diff = text
	}
	for _, ln := range strings.Split(d.Diff, "\n") {
		switch {
		case strings.HasPrefix(ln, "+"):
			d.Added++
		case strings.HasPrefix(ln, "-"):
			d.Removed++
		}
	}
	return d, nil
}

// allAdded renders new file content as a single all-added hunk.
func allAdded(b []byte) (diff string, binary, truncated bool) {
	if bytes.IndexByte(b, 0) >= 0 {
		return "", true, false
	}
	if len(b) > maxDiffBytes {
		b = b[:maxDiffBytes]
		truncated = true
	}
	text := strings.ReplaceAll(string(b), "\r\n", "\n")
	if text == "" {
		return "", false, truncated
	}
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	var sb strings.Builder
	fmt.Fprintf(&sb, "@@ -0,0 +1,%d @@\n", len(lines))
	for _, l := range lines {
		sb.WriteString("+" + l + "\n")
	}
	return sb.String(), false, truncated
}
