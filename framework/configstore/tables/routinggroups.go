package tables

import (
	"strings"
	"time"
)

// NormalizeModelNameKey builds the comparison key used to detect collisions
// between a routing group's virtual model name and real model names. It is
// intentionally simple (trim + lowercase) so the same key is computed the same
// way in the config store, the routing engine and the UI.
func NormalizeModelNameKey(name string) string {
	return strings.ToLower(strings.TrimSpace(name))
}

// Routing strategies supported by a routing group.
const (
	RoutingStrategyOrdered    = "ordered"
	RoutingStrategyRoundRobin = "round_robin"
	RoutingStrategyRandom     = "random"
	RoutingStrategyWeighted   = "weighted"
)

// TableRoutingGroup is a named pool of upstream (provider, model) members that
// can be addressed by its own virtual model name. A group is a first-class
// routing destination: clients send model = ModelName and the routing plugin
// resolves the members, applies the strategy and handles fallback.
type TableRoutingGroup struct {
	ID                string `gorm:"primaryKey;type:varchar(36)" json:"id"`
	Name              string `gorm:"type:varchar(120);not null;uniqueIndex:idx_routing_group_name" json:"name"`
	ModelName         string `gorm:"type:varchar(255);not null" json:"model_name"`
	ModelNameKey      string `gorm:"type:varchar(255);not null;uniqueIndex:idx_routing_group_model_name_key" json:"model_name_key"`
	Description       string `gorm:"type:text" json:"description"`
	Strategy          string `gorm:"type:varchar(20);not null;default:ordered" json:"strategy"`
	StickyEnabled     bool   `gorm:"not null;default:true" json:"sticky_enabled"`
	StickyTTLSeconds  int    `gorm:"not null;default:1800" json:"sticky_ttl_seconds"`
	StickyHeader      string `gorm:"type:varchar(64);not null;default:'x-bifrost-session-id'" json:"sticky_header"`
	StickyFingerprint bool   `gorm:"not null;default:false" json:"sticky_fingerprint"`
	Enabled           bool   `gorm:"not null;default:true" json:"enabled"`
	ConfigVersion     uint64 `gorm:"not null;default:1" json:"config_version"`
	// ModelContext is the context window advertised for the group's virtual
	// model. Nil means "not configured": callers fall back to the smallest
	// window among the group's members, which is the most this route can serve.
	ModelContext *int `gorm:"type:integer" json:"model_context,omitempty"`
	// MaxOutputTokens is the output ceiling advertised for the group's virtual
	// model. Nil means "not configured": callers fall back to the smallest
	// ceiling among the group's members.
	MaxOutputTokens *int `gorm:"type:integer" json:"max_output_tokens,omitempty"`

	Members []TableRoutingGroupMember `gorm:"foreignKey:GroupID;constraint:OnDelete:CASCADE" json:"members"`

	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// TableName for TableRoutingGroup.
func (TableRoutingGroup) TableName() string { return "routing_groups" }

// TableRoutingGroupMember is one upstream candidate inside a routing group.
type TableRoutingGroupMember struct {
	ID       string  `gorm:"primaryKey;type:varchar(36)" json:"id"`
	GroupID  string  `gorm:"type:varchar(36);not null;uniqueIndex:idx_routing_group_member_unique" json:"group_id"`
	Position int     `gorm:"not null;default:0" json:"position"`
	Provider string  `gorm:"type:varchar(64);not null;uniqueIndex:idx_routing_group_member_unique" json:"provider"`
	Model    string  `gorm:"type:varchar(255);not null;uniqueIndex:idx_routing_group_member_unique" json:"model"`
	Weight   float64 `gorm:"not null;default:1" json:"weight"`
	Enabled  bool    `gorm:"not null;default:true" json:"enabled"`
	// KeyIDs narrows the member to specific provider keys. Empty means "every
	// key configured on the provider", which is the default pool behaviour.
	KeyIDs []string `gorm:"type:text;serializer:json;default:null" json:"key_ids,omitempty"`
}

// TableName for TableRoutingGroupMember.
func (TableRoutingGroupMember) TableName() string { return "routing_group_members" }

// TableRoute maps an inbound model (glob), optionally constrained by provider
// and virtual key, to a routing group.
type TableRoute struct {
	ID                string  `gorm:"primaryKey;type:varchar(36)" json:"id"`
	Name              string  `gorm:"type:varchar(120);not null;uniqueIndex:idx_routing_route_name" json:"name"`
	Priority          int     `gorm:"not null;default:100;index:idx_routing_route_order,priority:1" json:"priority"`
	Position          int     `gorm:"not null;default:0;index:idx_routing_route_order,priority:2" json:"position"`
	Enabled           bool    `gorm:"not null;default:true" json:"enabled"`
	MatchModel        string  `gorm:"type:varchar(255);not null" json:"match_model"`
	MatchProvider     *string `gorm:"type:varchar(64)" json:"match_provider,omitempty"`
	MatchVirtualKeyID *string `gorm:"type:varchar(64)" json:"match_virtual_key_id,omitempty"`
	TargetGroupID     string  `gorm:"type:varchar(36);not null;index:idx_routing_route_target_group" json:"target_group_id"`

	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// TableName for TableRoute.
func (TableRoute) TableName() string { return "routes" }
