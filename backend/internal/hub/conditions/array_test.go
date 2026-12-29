package conditions

import (
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"strconv"
	"testing"
)

func TestArraySeverity(t *testing.T) {
	for _, tc := range []struct {
		degraded   int
		syncAction string
		want       string
	}{
		{0, "idle", ""},
		{0, "recover", ""},
		{-1, "idle", ""},
		{1, "recover", SeverityWarning},
		{1, "resync", SeverityWarning},
		{1, "repair", SeverityWarning},
		{1, "idle", SeverityCritical},
		{2, "frozen", SeverityCritical},
		// A check reads the array; it does not bring the member back.
		{1, "check", SeverityCritical},
		{1, "", SeverityCritical},
	} {
		if got := ArraySeverity(tc.degraded, tc.syncAction); got != tc.want {
			t.Errorf("ArraySeverity(%d, %q) = %q, want %q", tc.degraded, tc.syncAction, got, tc.want)
		}
	}
}

// The agent's event and the hub's condition must agree on what a rebuild is.
// The collector's set is unexported, so it is read from its source.
func TestRebuildActionsEqualTheCollectors(t *testing.T) {
	const path = "../../agent/collector/mdraid.go"
	file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
	if err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}

	var collector map[string]bool
	ast.Inspect(file, func(n ast.Node) bool {
		spec, ok := n.(*ast.ValueSpec)
		if !ok || len(spec.Names) != 1 || spec.Names[0].Name != "rebuildActions" || len(spec.Values) != 1 {
			return true
		}
		lit, ok := spec.Values[0].(*ast.CompositeLit)
		if !ok {
			t.Fatalf("rebuildActions in %s is no longer a map literal", path)
		}
		collector = map[string]bool{}
		for _, elt := range lit.Elts {
			kv, ok := elt.(*ast.KeyValueExpr)
			if !ok {
				t.Fatalf("rebuildActions in %s has an entry without a key", path)
			}
			key, ok := kv.Key.(*ast.BasicLit)
			if !ok {
				t.Fatalf("rebuildActions in %s has a key that is no literal", path)
			}
			action, err := strconv.Unquote(key.Value)
			if err != nil {
				t.Fatalf("unquote %s: %v", key.Value, err)
			}
			value, ok := kv.Value.(*ast.Ident)
			collector[action] = ok && value.Name == "true"
		}
		return false
	})
	if collector == nil {
		t.Fatalf("no rebuildActions in %s", path)
	}
	if !maps.Equal(collector, rebuildActions) {
		t.Errorf("rebuild actions differ: collector %v, hub %v", collector, rebuildActions)
	}
}
