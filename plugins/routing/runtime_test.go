package routing

import (
	"testing"
	"time"

	configstoreTables "github.com/maximhq/bifrost/framework/configstore/tables"
)

func testGroup() *Group {
	return &Group{
		ID: "g1", Name: "Daily", ModelName: "daily-coding", Strategy: configStrategyOrdered,
		Enabled: true, ConfigVersion: 1, StickyEnabled: true, StickyTTLSeconds: 1800,
		Members: []Member{
			{Provider: "openai", Model: "primary", Weight: 1, Position: 1, Enabled: true},
			{Provider: "openai", Model: "secondary", Weight: 1, Position: 2, Enabled: true},
		},
	}
}

func TestSelectOrderedAndSticky(t *testing.T) {
	rt := newRuntime()
	g := testGroup()
	now := time.Now()
	sel, ok := rt.Select(g, g.Members, "session-key", now)
	if !ok || sel.StickyHit || sel.Members[0].Model != "primary" {
		t.Fatalf("expected ordered primary selection, got %+v ok=%v", sel, ok)
	}
	rt.BindSticky("session-key", g.Members[1].Key(), time.Minute, now)
	sel, ok = rt.Select(g, g.Members, "session-key", now)
	if !ok || !sel.StickyHit || sel.Members[0].Model != "secondary" {
		t.Fatalf("expected sticky selection of secondary, got %+v", sel)
	}
}

func TestCooldownFallbackAndProbe(t *testing.T) {
	rt := newRuntime()
	g := testGroup()
	now := time.Now()
	rt.SetCooldown(g.Members[0].Key(), time.Minute, "server_error", now)
	sel, ok := rt.Select(g, g.Members, "", now)
	if !ok || sel.Members[0].Model != "secondary" {
		t.Fatalf("expected cooling member to be skipped, got %+v", sel)
	}
	rt.SetCooldown(g.Members[1].Key(), time.Minute, "server_error", now)
	sel, ok = rt.Select(g, g.Members, "", now)
	if !ok || !sel.Degraded {
		t.Fatalf("expected degraded single-flight probe, got %+v ok=%v", sel, ok)
	}
	if _, ok := rt.Select(g, g.Members, "", now); ok {
		t.Fatal("expected second concurrent probe to be rejected")
	}
	rt.FinishProbe(g.ID)
	rt.ClearCooldown(g.Members[0].Key())
	sel, ok = rt.Select(g, g.Members, "", now)
	if !ok || sel.Degraded || sel.Members[0].Model != "primary" {
		t.Fatalf("expected recovery after cooldown cleared, got %+v", sel)
	}
}

func TestRoundRobinAndWeighted(t *testing.T) {
	rt := newRuntime()
	g := testGroup()
	g.Strategy = configStrategyRoundRobin
	now := time.Now()
	first, _ := rt.Select(g, g.Members, "", now)
	second, _ := rt.Select(g, g.Members, "", now)
	if first.Members[0].Key() == second.Members[0].Key() {
		t.Fatalf("round robin did not rotate: %s then %s", first.Members[0].Key(), second.Members[0].Key())
	}
	g.Strategy = configStrategyWeighted
	g.Members[0].Weight = 2
	counts := map[string]int{}
	for i := 0; i < 40; i++ {
		sel, _ := rt.Select(g, g.Members, "", now)
		counts[sel.Members[0].Key()]++
	}
	if counts[g.Members[0].Key()] <= counts[g.Members[1].Key()] {
		t.Fatalf("expected weighted member to win more often: %+v", counts)
	}
}

func TestWeightedFractionalWeights(t *testing.T) {
	rt := newRuntime()
	g := testGroup()
	g.Strategy = configStrategyWeighted
	g.Members[0].Weight = 0.1
	g.Members[1].Weight = 0.2
	now := time.Now()
	counts := map[string]int{}
	for i := 0; i < 60; i++ {
		selection, ok := rt.Select(g, g.Members, "", now)
		if !ok {
			t.Fatal("expected weighted selection")
		}
		counts[selection.Members[0].Key()]++
	}
	if counts[g.Members[1].Key()] <= counts[g.Members[0].Key()] {
		t.Fatalf("expected 0.2 member to win more often: %+v", counts)
	}
}

func TestGlobAndRoutes(t *testing.T) {
	groups := []configstoreTables.TableRoutingGroup{{
		ID: "g1", Name: "Daily", ModelName: "daily-coding", ModelNameKey: "daily-coding",
		Strategy: configStrategyOrdered, Enabled: true, ConfigVersion: 1, StickyEnabled: true,
		Members: []configstoreTables.TableRoutingGroupMember{
			{ID: "m1", Provider: "openai", Model: "primary", Position: 1, Weight: 1, Enabled: true},
		},
	}}
	provider := "openai"
	routes := []configstoreTables.TableRoute{
		{ID: "r1", Name: "glob", Priority: 20, MatchModel: "gpt-4*", TargetGroupID: "g1", Enabled: true},
		{ID: "r2", Name: "exact", Priority: 10, MatchModel: "gpt-4o-mini", TargetGroupID: "g1", Enabled: true, MatchProvider: &provider},
	}
	snap := newSnapshot(groups, routes)
	if r := snap.MatchRoute("gpt-4o-mini", "openai", ""); r == nil || r.ID != "r2" {
		t.Fatalf("expected higher priority exact route, got %+v", r)
	}
	if r := snap.MatchRoute("gpt-4-turbo", "", ""); r == nil || r.ID != "r1" {
		t.Fatalf("expected glob route, got %+v", r)
	}
	if r := snap.MatchRoute("claude-3", "", ""); r != nil {
		t.Fatalf("expected no match, got %+v", r)
	}
	if g := snap.GroupByModel("DAILY-CODING "); g == nil {
		t.Fatal("expected normalized model name lookup to match")
	}
}
