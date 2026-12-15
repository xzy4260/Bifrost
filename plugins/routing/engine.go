package routing

import (
	"sort"
	"strings"

	configstoreTables "github.com/maximhq/bifrost/framework/configstore/tables"
)

// Group is the immutable, runtime-facing view of a routing group.
type Group struct {
	ID                string
	Name              string
	ModelName         string
	ModelNameKey      string
	Description       string
	Strategy          string
	StickyEnabled     bool
	StickyTTLSeconds  int
	StickyHeader      string
	StickyFingerprint bool
	Enabled           bool
	ConfigVersion     uint64
	ModelContext      *int
	MaxOutputTokens   *int
	Members           []Member
}

// Member is one upstream candidate inside a group.
type Member struct {
	ID       string
	Provider string
	Model    string
	Weight   float64
	Position int
	Enabled  bool
	// KeyIDs limits the member to specific provider keys; empty means all of them.
	KeyIDs []string
}

// Key returns the (provider, model) identity used for dedupe and cooldown keys.
func (m Member) Key() string { return m.Provider + "|" + m.Model }

// Route maps an inbound model to a group.
type Route struct {
	ID                string
	Name              string
	Priority          int
	Position          int
	Enabled           bool
	MatchModel        string
	MatchProvider     string
	MatchVirtualKeyID string
	TargetGroupID     string
}

// Snapshot is an immutable view of the routing configuration. A new snapshot is
// published on every write, so request handling never takes a lock to read
// configuration.
type Snapshot struct {
	Groups     map[string]*Group
	ByModelKey map[string]*Group
	Routes     []*Route
}

func newSnapshot(groups []configstoreTables.TableRoutingGroup, routes []configstoreTables.TableRoute) *Snapshot {
	s := &Snapshot{
		Groups:     make(map[string]*Group, len(groups)),
		ByModelKey: make(map[string]*Group, len(groups)),
		Routes:     make([]*Route, 0, len(routes)),
	}
	for i := range groups {
		row := groups[i]
		g := &Group{
			ID:                row.ID,
			Name:              row.Name,
			ModelName:         row.ModelName,
			ModelNameKey:      row.ModelNameKey,
			Description:       row.Description,
			Strategy:          row.Strategy,
			StickyEnabled:     row.StickyEnabled,
			StickyTTLSeconds:  row.StickyTTLSeconds,
			StickyHeader:      strings.ToLower(strings.TrimSpace(row.StickyHeader)),
			StickyFingerprint: row.StickyFingerprint,
			Enabled:           row.Enabled,
			ConfigVersion:     row.ConfigVersion,
			ModelContext:      row.ModelContext,
			MaxOutputTokens:   row.MaxOutputTokens,
		}
		if g.StickyHeader == "" {
			g.StickyHeader = defaultStickyHeader
		}
		for _, member := range row.Members {
			g.Members = append(g.Members, Member{
				ID:       member.ID,
				Provider: member.Provider,
				Model:    member.Model,
				Weight:   member.Weight,
				Position: member.Position,
				Enabled:  member.Enabled,
				KeyIDs:   member.KeyIDs,
			})
		}
		sort.SliceStable(g.Members, func(a, b int) bool {
			return g.Members[a].Position < g.Members[b].Position
		})
		s.Groups[g.ID] = g
		key := g.ModelNameKey
		if key == "" {
			key = configstoreTables.NormalizeModelNameKey(g.ModelName)
		}
		s.ByModelKey[key] = g
	}
	for _, row := range routes {
		route := &Route{
			ID:            row.ID,
			Name:          row.Name,
			Priority:      row.Priority,
			Position:      row.Position,
			Enabled:       row.Enabled,
			MatchModel:    row.MatchModel,
			TargetGroupID: row.TargetGroupID,
		}
		if row.MatchProvider != nil {
			route.MatchProvider = *row.MatchProvider
		}
		if row.MatchVirtualKeyID != nil {
			route.MatchVirtualKeyID = *row.MatchVirtualKeyID
		}
		s.Routes = append(s.Routes, route)
	}
	sort.SliceStable(s.Routes, func(a, b int) bool {
		x, y := s.Routes[a], s.Routes[b]
		if x.Priority != y.Priority {
			return x.Priority < y.Priority
		}
		if x.Position != y.Position {
			return x.Position < y.Position
		}
		return x.ID < y.ID
	})
	return s
}

// GroupByModel returns the enabled group whose virtual model name matches.
func (s *Snapshot) GroupByModel(model string) *Group {
	if s == nil {
		return nil
	}
	return s.ByModelKey[configstoreTables.NormalizeModelNameKey(model)]
}

// MatchRoute returns the first route whose conditions match the request, in
// evaluation order.
func (s *Snapshot) MatchRoute(model, provider, virtualKeyID string) *Route {
	if s == nil {
		return nil
	}
	for _, route := range s.Routes {
		if !route.Enabled || route.MatchModel == "" {
			continue
		}
		if route.MatchProvider != "" && !strings.EqualFold(route.MatchProvider, provider) {
			continue
		}
		if route.MatchVirtualKeyID != "" && route.MatchVirtualKeyID != virtualKeyID {
			continue
		}
		if globMatch(route.MatchModel, model) {
			return route
		}
	}
	return nil
}

// globMatch matches name against a glob pattern supporting * and ?. Unlike
// path.Match it has no separator semantics, so model ids containing "/" are
// matched literally.
func globMatch(pattern, name string) bool {
	p := []rune(strings.ToLower(pattern))
	n := []rune(strings.ToLower(name))
	var match func(pi, ni int) bool
	match = func(pi, ni int) bool {
		for pi < len(p) {
			switch p[pi] {
			case '*':
				for pi < len(p) && p[pi] == '*' {
					pi++
				}
				if pi == len(p) {
					return true
				}
				for k := ni; k <= len(n); k++ {
					if match(pi, k) {
						return true
					}
				}
				return false
			case '?':
				if ni >= len(n) {
					return false
				}
				pi++
				ni++
			default:
				if ni >= len(n) || p[pi] != n[ni] {
					return false
				}
				pi++
				ni++
			}
		}
		return ni == len(n)
	}
	return match(0, 0)
}
