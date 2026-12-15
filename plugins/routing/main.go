// Package routing implements the routing / routing-group engine.
//
// A routing group is a named pool of (provider, model) members addressed by its
// own virtual model name. A route maps an inbound model to a group. The plugin
// decides in PreRequestHook, records per-attempt outcomes in PostLLMHook and
// keeps node-local session affinity, cooldowns and cursors in Runtime.
package routing

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/maximhq/bifrost/core/schemas"
	"github.com/maximhq/bifrost/framework/configstore"
	configstoreTables "github.com/maximhq/bifrost/framework/configstore/tables"
)

// PluginName is the name of the routing plugin.
const PluginName = "routing"

const (
	configStrategyOrdered    = configstoreTables.RoutingStrategyOrdered
	configStrategyRoundRobin = configstoreTables.RoutingStrategyRoundRobin
	configStrategyRandom     = configstoreTables.RoutingStrategyRandom
	configStrategyWeighted   = configstoreTables.RoutingStrategyWeighted

	defaultStickyHeader = "x-bifrost-session-id"

	maxTotalAttempts = 6
	maxGroupAttempts = 4
)

// Minimum/maximum sticky TTL accepted by the API and the engine.
const (
	MinStickyTTLSeconds = 60
	MaxStickyTTLSeconds = 86400
)

var sessionHeaderAliases = []string{"x-session-id", "session-id", "x-conversation-id", "conversation-id"}

// Config is the plugin configuration. The plugin has no user-tunable options
// today; the type exists so persisted plugin config round-trips.
type Config struct{}

// Governance is what the routing plugin needs from the governance plugin:
// resolving the request's access so candidates can be filtered by the virtual
// key's provider/model grants. Authorization itself stays with governance and
// runs again for every attempt.
type Governance interface {
	ResolveAccess(ctx *schemas.BifrostContext) (schemas.Access, error)
}

// RoutingPlugin owns the routing configuration snapshot and per-node runtime.
type RoutingPlugin struct {
	store      configstore.ConfigStore
	logger     schemas.Logger
	governance Governance

	snapshot atomic.Pointer[Snapshot]
	runtime  *Runtime

	reloadMu sync.Mutex
}

// Init builds the routing plugin and loads the current configuration.
func Init(ctx context.Context, config *Config, logger schemas.Logger, store configstore.ConfigStore, governance Governance) (*RoutingPlugin, error) {
	plugin := &RoutingPlugin{
		store:      store,
		logger:     logger,
		governance: governance,
		runtime:    newRuntime(),
	}
	plugin.snapshot.Store(newSnapshot(nil, nil))
	if store != nil {
		if err := plugin.Reload(ctx); err != nil {
			return nil, err
		}
	}
	return plugin, nil
}

// GetName returns the plugin name.
func (*RoutingPlugin) GetName() string { return PluginName }

// Cleanup releases runtime state.
func (p *RoutingPlugin) Cleanup() error {
	p.snapshot.Store(newSnapshot(nil, nil))
	return nil
}

// Reload rebuilds the routing snapshot from the config store.
func (p *RoutingPlugin) Reload(ctx context.Context) error {
	p.reloadMu.Lock()
	defer p.reloadMu.Unlock()
	if p.store == nil {
		p.snapshot.Store(newSnapshot(nil, nil))
		return nil
	}
	groups, err := p.store.GetRoutingGroups(ctx)
	if err != nil {
		return fmt.Errorf("failed to load routing groups: %w", err)
	}
	routes, err := p.store.GetRoutes(ctx)
	if err != nil {
		return fmt.Errorf("failed to load routes: %w", err)
	}
	previous := p.snapshot.Load()
	next := newSnapshot(groups, routes)
	p.snapshot.Store(next)
	if previous != nil {
		for id := range previous.Groups {
			if _, ok := next.Groups[id]; !ok {
				p.runtime.DropGroup(id)
			}
		}
	}
	return nil
}

// ReloadGroup reloads the snapshot after one group changed.
func (p *RoutingPlugin) ReloadGroup(ctx context.Context, _ string) error { return p.Reload(ctx) }

// RemoveGroup drops runtime state for a deleted group and reloads.
func (p *RoutingPlugin) RemoveGroup(ctx context.Context, id string) error {
	err := p.Reload(ctx)
	p.runtime.DropGroup(id)
	return err
}

// ReloadRoute reloads the snapshot after one route changed.
func (p *RoutingPlugin) ReloadRoute(ctx context.Context, _ string) error { return p.Reload(ctx) }

// RemoveRoute reloads the snapshot after one route was deleted.
func (p *RoutingPlugin) RemoveRoute(ctx context.Context, _ string) error { return p.Reload(ctx) }

// Snapshot exposes the current configuration view.
func (p *RoutingPlugin) Snapshot() *Snapshot { return p.snapshot.Load() }

// HTTP transport hooks: only the response-header hook is used.

func (*RoutingPlugin) HTTPTransportPreAuthHook(*schemas.BifrostContext, *schemas.HTTPRequest) (*schemas.HTTPResponse, error) {
	return nil, nil
}

func (*RoutingPlugin) HTTPTransportPreHook(*schemas.BifrostContext, *schemas.HTTPRequest) (*schemas.HTTPResponse, error) {
	return nil, nil
}

func (*RoutingPlugin) HTTPTransportPostHook(*schemas.BifrostContext, *schemas.HTTPRequest, *schemas.HTTPResponse) error {
	return nil
}

func (*RoutingPlugin) HTTPTransportStreamChunkHook(_ *schemas.BifrostContext, _ *schemas.HTTPRequest, chunk *schemas.BifrostStreamChunk) (*schemas.BifrostStreamChunk, error) {
	return chunk, nil
}

// HTTPTransportResponseHeadersHook stamps the routing outcome on the response.
func (*RoutingPlugin) HTTPTransportResponseHeadersHook(ctx *schemas.BifrostContext, _ *schemas.HTTPRequest, resp *schemas.HTTPResponseMetadata) error {
	state, _ := ctx.Value(ctxKeyRoutingState).(*requestState)
	if state == nil {
		return nil
	}
	if state.groupName != "" {
		resp.SetHeader("x-bifrost-route-group", state.groupName)
	}
	if state.servedProvider != "" {
		resp.SetHeader("x-bifrost-routed-model", state.servedProvider+"/"+state.servedModel)
	} else if state.selected != nil {
		resp.SetHeader("x-bifrost-routed-model", state.selected.Provider+"/"+state.selected.Model)
	}
	if state.groupID != "" {
		if state.stickyHit {
			resp.SetHeader("x-bifrost-sticky", "hit")
		} else {
			resp.SetHeader("x-bifrost-sticky", "miss")
		}
	}
	return nil
}

// ctxKeyRoutingState carries the per-request routing state across hooks.
const ctxKeyRoutingState = schemas.BifrostContextKey("bifrost-routing-state")

// setRoutingDecision publishes the group resolution on the request context so
// the logging plugin can show which virtual model was asked for and which
// member actually serves it. Any classification calls already recorded on the
// context are kept: this only fills the decision fields.
func setRoutingDecision(ctx *schemas.BifrostContext, state *requestState) {
	metadata, _ := schemas.RoutingMetadataFromContext(ctx)
	if metadata == nil {
		metadata = &schemas.BifrostRoutingMetadata{}
	}
	metadata.RouteGroupID = state.groupID
	metadata.RouteGroupName = state.groupName
	metadata.RequestedModel = state.requested
	ctx.SetValue(schemas.BifrostContextKeyRoutingMetadata, metadata)
}

// markRoutingServed records the member that served the request. It runs on the
// successful attempt only: failed attempts leave the decision without a served
// member, which the UI reads as "nothing served this request".
func markRoutingServed(ctx *schemas.BifrostContext, provider, model string) {
	metadata, _ := schemas.RoutingMetadataFromContext(ctx)
	if metadata == nil {
		return
	}
	metadata.ServedProvider = provider
	metadata.ServedModel = model
	ctx.SetValue(schemas.BifrostContextKeyRoutingMetadata, metadata)
}

// pinMemberKey limits the next attempt's key selection to the member's
// configured key pool, rotating through it attempt by attempt. An empty pool
// clears the pin so a previous attempt's key cannot leak into this one.
func pinMemberKey(ctx *schemas.BifrostContext, member Member, attempt int) {
	if len(member.KeyIDs) == 0 {
		ctx.SetValue(schemas.BifrostContextKeyRoutingPinnedAPIKeyID, "")
		return
	}
	ctx.SetValue(schemas.BifrostContextKeyRoutingPinnedAPIKeyID, member.KeyIDs[attempt%len(member.KeyIDs)])
}

type requestState struct {
	requestID      string
	groupID        string
	groupName      string
	strategy       string
	requested      string
	selected       *Member
	servedProvider string
	servedModel    string
	stickyHit      bool
	stickyEligible bool
	sessionKey     string
	stickyTTL      time.Duration
	attempts       int
	unavailable    *schemas.BifrostError
	degraded       bool
}

// PreRequestHook decides the group, the members and the fallback chain.
func (p *RoutingPlugin) PreRequestHook(ctx *schemas.BifrostContext, req *schemas.BifrostRequest) error {
	if req.RequestType == schemas.PassthroughRequest || req.RequestType == schemas.PassthroughStreamRequest {
		return nil
	}
	snap := p.snapshot.Load()
	if snap == nil || len(snap.Groups) == 0 {
		return nil
	}

	provider, model, existingFallbacks := req.GetRequestFields()
	if model == "" {
		return nil
	}

	group := snap.GroupByModel(model)
	fromRoute := false
	if group != nil {
		if !group.Enabled {
			p.setUnavailable(ctx, nil, group.Name, fmt.Sprintf("routing group %q is disabled", group.Name))
			return nil
		}
	} else {
		vkID := virtualKeyIDFromContext(ctx)
		route := snap.MatchRoute(model, string(provider), vkID)
		if route == nil {
			return nil
		}
		target := snap.Groups[route.TargetGroupID]
		if target == nil {
			p.setUnavailable(ctx, nil, "", fmt.Sprintf("route %q targets a routing group that no longer exists", route.Name))
			return nil
		}
		if !target.Enabled {
			p.setUnavailable(ctx, target, target.Name, fmt.Sprintf("routing group %q referenced by route %q is disabled", target.Name, route.Name))
			return nil
		}
		group = target
		fromRoute = true
	}

	access, err := p.resolveAccess(ctx)
	if err != nil {
		p.logger.Warn("[routing] failed to resolve access for group %s: %v", group.Name, err)
	}

	candidates := make([]Member, 0, len(group.Members))
	for _, member := range group.Members {
		if !member.Enabled {
			continue
		}
		if access != nil && !providerAllowed(access, member.Provider, member.Model) {
			continue
		}
		candidates = append(candidates, member)
	}
	if len(candidates) == 0 {
		p.setUnavailable(ctx, group, group.Name, fmt.Sprintf("routing group %q has no upstream member the request is allowed to use", group.Name))
		return nil
	}

	sessionID := resolveSessionID(ctx, group)
	sessionKey := ""
	if sessionID != "" {
		sessionKey = hashSessionKey(group.ID, virtualKeyIDFromContext(ctx), sessionID)
	}

	now := time.Now()
	selection, available := p.runtime.Select(group, candidates, sessionKey, now)
	if !available {
		p.setUnavailable(ctx, group, group.Name, fmt.Sprintf("every member of routing group %q is cooling down", group.Name))
		return nil
	}

	selected := selection.Members[0]
	fallbacks := buildFallbacks(selection.Members, existingFallbacks)

	req.SetProvider(schemas.ModelProvider(selected.Provider))
	req.SetModel(selected.Model)
	req.SetFallbacks(fallbacks)

	ttl := time.Duration(group.StickyTTLSeconds) * time.Second
	if ttl <= 0 {
		ttl = 30 * time.Minute
	}
	state := &requestState{
		requestID:      requestIDFromContext(ctx),
		groupID:        group.ID,
		groupName:      group.Name,
		strategy:       group.Strategy,
		requested:      model,
		selected:       &selected,
		stickyHit:      selection.StickyHit,
		stickyEligible: group.StickyEnabled && sessionKey != "",
		sessionKey:     sessionKey,
		stickyTTL:      ttl,
		degraded:       selection.Degraded,
	}
	if fromRoute && provider != "" {
		// A route may rewrite an already provider-qualified request; the
		// selected provider supersedes it.
		state.requested = model
	}
	ctx.SetValue(ctxKeyRoutingState, state)
	pinMemberKey(ctx, selected, 0)
	setRoutingDecision(ctx, state)
	// The decision must exist before the caller identity is attached to it.
	p.runtime.StartDecision(state.requestID, now)
	// Who called is part of the board's picture: the caller's address and agent
	// label the connection lane.
	p.runtime.UpdateDecision(state.requestID, func(d *Decision) {
		if ip, ok := ctx.Value(schemas.BifrostContextKeyCallerAddr).(string); ok && ip != "" {
			d.ClientIP = ip
		} else if ip, ok := ctx.Value(schemas.BifrostContextKeyClientIP).(string); ok {
			d.ClientIP = ip
		}
		if ua, ok := ctx.Value(schemas.BifrostContextKeyUserAgent).(string); ok {
			d.UserAgent = ua
		}
	})
	if state.stickyEligible {
		p.runtime.RecordSticky(selection.StickyHit)
	}
	p.runtime.UpdateDecision(state.requestID, func(d *Decision) {
		d.GroupID = group.ID
		d.GroupName = group.Name
		d.RequestedModel = model
		d.Strategy = group.Strategy
		d.SelectedProvider = selected.Provider
		d.SelectedModel = selected.Model
		d.StickyHit = selection.StickyHit
		d.StickyEligible = state.stickyEligible
	})
	return nil
}

// PreLLMHook records the attempt on the context and short-circuits when the
// group cannot serve the request at all.
func (p *RoutingPlugin) PreLLMHook(ctx *schemas.BifrostContext, req *schemas.BifrostRequest) (*schemas.BifrostRequest, *schemas.LLMPluginShortCircuit, error) {
	state, _ := ctx.Value(ctxKeyRoutingState).(*requestState)
	if state == nil {
		return req, nil, nil
	}
	if state.unavailable != nil {
		return req, &schemas.LLMPluginShortCircuit{Error: state.unavailable}, nil
	}
	provider, model, _ := req.GetRequestFields()
	state.attempts++
	ctx.SetValue(ctxKeyRoutingAttempt, attempt{Provider: string(provider), Model: model, At: time.Now()})
	if group := p.snapshot.Load().Groups[state.groupID]; group != nil {
		if member, ok := findMember(group, string(provider), model); ok {
			// Retries walk the member's key pool instead of hammering the same key.
			pinMemberKey(ctx, member, state.attempts-1)
		}
	}
	p.runtime.UpdateDecision(state.requestID, func(d *Decision) {
		d.Attempts = state.attempts
	})
	return req, nil, nil
}

type attempt struct {
	Provider string
	Model    string
	At       time.Time
}

const ctxKeyRoutingAttempt = schemas.BifrostContextKey("bifrost-routing-attempt")

// PostLLMHook updates cooldowns, session affinity and the decision record.
func (p *RoutingPlugin) PostLLMHook(ctx *schemas.BifrostContext, resp *schemas.BifrostResponse, bifrostErr *schemas.BifrostError) (*schemas.BifrostResponse, *schemas.BifrostError, error) {
	state, _ := ctx.Value(ctxKeyRoutingState).(*requestState)
	if state == nil {
		return resp, bifrostErr, nil
	}
	att, _ := ctx.Value(ctxKeyRoutingAttempt).(attempt)
	now := time.Now()

	group := p.snapshot.Load().Groups[state.groupID]
	if group == nil {
		return resp, bifrostErr, nil
	}
	member, isMember := findMember(group, att.Provider, att.Model)

	if bifrostErr == nil {
		if isMember {
			p.runtime.ClearCooldown(member.Key())
			p.runtime.FinishProbe(group.ID)
			if state.stickyEligible {
				p.runtime.BindSticky(state.sessionKey, member.Key(), state.stickyTTL, now)
			}
		} else {
			p.runtime.FinishProbe(group.ID)
		}
		state.servedProvider = att.Provider
		state.servedModel = att.Model
		markRoutingServed(ctx, att.Provider, att.Model)
		// Core records the key it selected; capture it so the board can show
		// which of the member's keys actually served the request.
		selectedKeyID, _ := ctx.Value(schemas.BifrostContextKeySelectedKeyID).(string)
		selectedKeyName, _ := ctx.Value(schemas.BifrostContextKeySelectedKeyName).(string)
		if selectedKeyID != "" || selectedKeyName != "" {
			p.runtime.UpdateDecision(state.requestID, func(d *Decision) {
				d.SelectedKeyID = selectedKeyID
				d.SelectedKeyName = selectedKeyName
			})
		}
		p.runtime.RecordSuccess(state.requestID, att.Provider, att.Model)
		return resp, bifrostErr, nil
	}

	class := classifyError(bifrostErr)
	if isMember {
		if d, ok := cooldownFor(class, bifrostErr, now); ok {
			p.runtime.SetCooldown(member.Key(), d, class, now)
		}
		if class != "" {
			p.runtime.FinishProbe(group.ID)
		}
	}
	p.runtime.RecordFailure(state.requestID, class)
	return resp, bifrostErr, nil
}

// resolveAccess asks governance what the request may reach. A missing
// governance plugin leaves candidates unfiltered; the per-attempt governance
// hook still enforces authorization.
func (p *RoutingPlugin) resolveAccess(ctx *schemas.BifrostContext) (schemas.Access, error) {
	if p.governance == nil {
		return nil, nil
	}
	return p.governance.ResolveAccess(ctx)
}

func providerAllowed(access schemas.Access, provider, model string) bool {
	if access == nil {
		return true
	}
	for _, candidate := range access.ProvidersForModel(model) {
		if candidate.Provider == provider {
			return true
		}
	}
	return false
}

func buildFallbacks(groupMembers []Member, userFallbacks []schemas.Fallback) []schemas.Fallback {
	seen := make(map[string]struct{})
	fallbacks := make([]schemas.Fallback, 0, len(groupMembers)+len(userFallbacks))
	add := func(f schemas.Fallback) {
		key := string(f.Provider) + "|" + f.Model
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		fallbacks = append(fallbacks, f)
	}
	groupBudget := len(groupMembers) - 1
	if groupBudget > maxGroupAttempts-1 {
		groupBudget = maxGroupAttempts - 1
	}
	for i := 1; i <= groupBudget; i++ {
		member := groupMembers[i]
		add(schemas.Fallback{Provider: schemas.ModelProvider(member.Provider), Model: member.Model})
	}
	for _, fallback := range userFallbacks {
		if len(fallbacks)+1 >= maxTotalAttempts {
			break
		}
		add(fallback)
	}
	return fallbacks
}

func findMember(group *Group, provider, model string) (Member, bool) {
	for _, member := range group.Members {
		if member.Provider == provider && member.Model == model {
			return member, true
		}
	}
	return Member{}, false
}

// classifyError maps an attempt error to a cooldown class. Empty means "do not
// cool down".
func classifyError(bifrostErr *schemas.BifrostError) string {
	if bifrostErr == nil {
		return ""
	}
	status := 0
	if bifrostErr.StatusCode != nil {
		status = *bifrostErr.StatusCode
	}
	typeName := ""
	if bifrostErr.Type != nil {
		typeName = strings.ToLower(*bifrostErr.Type)
	}
	switch {
	case status == 429:
		return "rate_limit"
	case status == 401 || status == 403:
		return "auth"
	case status >= 500 && status <= 599:
		return "server_error"
	case status == 400 || status == 404 || status == 422:
		return "client_error"
	case status == 499 || strings.Contains(typeName, "cancel"):
		return "cancelled"
	case strings.Contains(typeName, "timeout") || strings.Contains(typeName, "deadline"):
		return "timeout"
	case status == 0:
		if strings.Contains(typeName, "network") || strings.Contains(typeName, "connection") {
			return "network"
		}
	}
	return ""
}

func cooldownFor(class string, bifrostErr *schemas.BifrostError, now time.Time) (time.Duration, bool) {
	switch class {
	case "rate_limit":
		if bifrostErr.ExtraFields.RetryAfter > 0 {
			return time.Duration(bifrostErr.ExtraFields.RetryAfter) * time.Millisecond, true
		}
		return 30 * time.Second, true
	case "server_error", "timeout", "network":
		return 30 * time.Second, true
	case "auth":
		return 10 * time.Minute, true
	default:
		return 0, false
	}
}

func resolveSessionID(ctx *schemas.BifrostContext, group *Group) string {
	headers, _ := ctx.Value(schemas.BifrostContextKeyRequestHeaders).(map[string]string)
	if len(headers) > 0 {
		if group != nil && group.StickyHeader != "" {
			if v := strings.TrimSpace(headers[group.StickyHeader]); v != "" {
				return v
			}
		}
		for _, alias := range sessionHeaderAliases {
			if v := strings.TrimSpace(headers[alias]); v != "" {
				return v
			}
		}
	}
	if group != nil && group.StickyFingerprint {
		if fp := requestFingerprint(ctx, group); fp != "" {
			return fp
		}
	}
	return ""
}

// requestFingerprint is the opt-in weak affinity mode: it hashes the system
// prompt and the first user message so clients that send no session header can
// still be bound. It is off by default because two independent conversations
// sharing a prefix would collapse onto one member.
func requestFingerprint(ctx *schemas.BifrostContext, group *Group) string {
	raw, _ := ctx.Value(ctxKeyRoutingFingerprintInput).(string)
	if raw == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("fingerprint|" + group.ID + "|" + raw))
	return "fp:" + hex.EncodeToString(sum[:16])
}

// SetFingerprintInput publishes the text used by fingerprint affinity. The
// HTTP transport calls it with the system and first user message prefixes;
// until then fingerprint mode simply has nothing to hash.
const ctxKeyRoutingFingerprintInput = schemas.BifrostContextKey("bifrost-routing-fingerprint-input")

func hashSessionKey(groupID, virtualKeyID, sessionID string) string {
	sum := sha256.Sum256([]byte(groupID + "|" + virtualKeyID + "|" + sessionID))
	return groupID + "|" + hex.EncodeToString(sum[:])
}

func virtualKeyIDFromContext(ctx *schemas.BifrostContext) string {
	if v, ok := ctx.Value(schemas.BifrostContextKeyGovernanceVirtualKeyID).(string); ok {
		return v
	}
	return ""
}

func requestIDFromContext(ctx *schemas.BifrostContext) string {
	if v, ok := ctx.Value(schemas.BifrostContextKeyRequestID).(string); ok && v != "" {
		return v
	}
	return uuid.NewString()
}

func (p *RoutingPlugin) setUnavailable(ctx *schemas.BifrostContext, group *Group, groupName, message string) {
	status := 503
	code := "routing_group_unavailable"
	errType := "routing_unavailable"
	state := &requestState{
		requestID: requestIDFromContext(ctx),
		groupName: groupName,
		unavailable: &schemas.BifrostError{
			StatusCode:     &status,
			Type:           &errType,
			AllowFallbacks: schemas.Ptr(false),
			Error: &schemas.ErrorField{
				Type:    &errType,
				Code:    &code,
				Message: message,
			},
		},
	}
	if group != nil {
		state.groupID = group.ID
		state.strategy = group.Strategy
	}
	ctx.SetValue(ctxKeyRoutingState, state)
	p.runtime.StartDecision(state.requestID, time.Now())
	p.runtime.UpdateDecision(state.requestID, func(d *Decision) {
		d.Status = "failed"
		d.ErrorClass = "unavailable"
		if group != nil {
			d.GroupID = group.ID
			d.GroupName = group.Name
		} else {
			d.GroupName = groupName
		}
	})
}

// --- Read APIs used by the HTTP handler -------------------------------------

// GroupOverview is one row of the overview dashboard.
type GroupOverview struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ModelName     string `json:"model_name"`
	Strategy      string `json:"strategy"`
	Enabled       bool   `json:"enabled"`
	MemberCount   int    `json:"member_count"`
	HealthyCount  int    `json:"healthy_count"`
	StickyEnabled bool   `json:"sticky_enabled"`
	RouteCount    int    `json:"route_count"`
}

// Overview is the dashboard payload. Statistics and decisions are node-local.
type Overview struct {
	Groups         []GroupOverview `json:"groups"`
	Stats          Stats           `json:"stats"`
	Decisions      []Decision      `json:"decisions"`
	StickyBindings int             `json:"sticky_bindings"`
	RuntimeMode    string          `json:"runtime_mode"`
	TotalGroups    int             `json:"total_groups"`
	TotalRoutes    int             `json:"total_routes"`
	EnabledGroups  int             `json:"enabled_groups"`
}

// Changes returns the runtime's dashboard wake-up signal.
func (p *RoutingPlugin) Changes() <-chan struct{} {
	return p.runtime.Changes()
}

// NotifyChange wakes dashboard readers after a configuration reload.
func (p *RoutingPlugin) NotifyChange() {
	p.runtime.NotifyChange()
}

// Overview builds the dashboard payload.
func (p *RoutingPlugin) Overview(limit int) Overview {
	snap := p.snapshot.Load()
	out := Overview{RuntimeMode: "in-memory-node", Groups: []GroupOverview{}}
	if snap == nil {
		return out
	}
	now := time.Now()
	counts := make(map[string]int)
	for _, route := range snap.Routes {
		counts[route.TargetGroupID]++
		out.TotalRoutes++
	}
	for _, group := range snap.Groups {
		row := GroupOverview{
			ID:            group.ID,
			Name:          group.Name,
			ModelName:     group.ModelName,
			Strategy:      group.Strategy,
			Enabled:       group.Enabled,
			StickyEnabled: group.StickyEnabled,
			RouteCount:    counts[group.ID],
		}
		cooling := p.runtime.Cooldowns(group.ID, now)
		for _, member := range group.Members {
			if !member.Enabled {
				continue
			}
			row.MemberCount++
			if _, ok := cooling[member.Key()]; !ok {
				row.HealthyCount++
			}
		}
		out.Groups = append(out.Groups, row)
		out.TotalGroups++
		if group.Enabled {
			out.EnabledGroups++
		}
	}
	sort.Slice(out.Groups, func(a, b int) bool { return out.Groups[a].Name < out.Groups[b].Name })
	out.Stats = p.runtime.StatsSnapshot()
	out.Decisions = p.runtime.Decisions(limit)
	out.StickyBindings = p.runtime.StickyCount()
	return out
}

// MemberHealth is one member's node-local health state.
type MemberHealth struct {
	GroupID      string     `json:"group_id"`
	GroupName    string     `json:"group_name"`
	Provider     string     `json:"provider"`
	Model        string     `json:"model"`
	Weight       float64    `json:"weight"`
	Enabled      bool       `json:"enabled"`
	Cooling      bool       `json:"cooling"`
	CoolingUntil *time.Time `json:"cooling_until,omitempty"`
	Reason       string     `json:"reason,omitempty"`
	Failures     int        `json:"failures,omitempty"`
}

// Health lists every member with its cooldown state.
func (p *RoutingPlugin) Health() []MemberHealth {
	snap := p.snapshot.Load()
	if snap == nil {
		return nil
	}
	now := time.Now()
	var out []MemberHealth
	for _, group := range snap.Groups {
		cooling := p.runtime.Cooldowns(group.ID, now)
		for _, member := range group.Members {
			row := MemberHealth{
				GroupID:   group.ID,
				GroupName: group.Name,
				Provider:  member.Provider,
				Model:     member.Model,
				Weight:    member.Weight,
				Enabled:   member.Enabled,
			}
			if entry, ok := cooling[member.Key()]; ok {
				until := entry.Until
				row.Cooling = true
				row.CoolingUntil = &until
				row.Reason = entry.Reason
				row.Failures = entry.Failures
			}
			out = append(out, row)
		}
	}
	return out
}

// DecisionList returns the decision ring newest first.
func (p *RoutingPlugin) DecisionList(limit int) []Decision { return p.runtime.Decisions(limit) }

// MemberView is one ordered candidate in a route test.
type MemberView struct {
	Provider string  `json:"provider"`
	Model    string  `json:"model"`
	Weight   float64 `json:"weight"`
	Position int     `json:"position"`
}

// RouteTestResult is the read-only result of POST /api/routing/routes/test.
type RouteTestResult struct {
	Matched          bool         `json:"matched"`
	Source           string       `json:"source,omitempty"`
	RouteID          string       `json:"route_id,omitempty"`
	RouteName        string       `json:"route_name,omitempty"`
	GroupID          string       `json:"group_id,omitempty"`
	GroupName        string       `json:"group_name,omitempty"`
	ModelName        string       `json:"model_name,omitempty"`
	Strategy         string       `json:"strategy,omitempty"`
	Enabled          bool         `json:"enabled"`
	SelectedProvider string       `json:"selected_provider,omitempty"`
	SelectedModel    string       `json:"selected_model,omitempty"`
	OrderedMembers   []MemberView `json:"ordered_members,omitempty"`
	Reason           string       `json:"reason,omitempty"`
}

// TestMatch resolves a request against the snapshot without consuming cursors,
// SWRR budgets or sticky bindings.
func (p *RoutingPlugin) TestMatch(model, provider, virtualKeyID string) RouteTestResult {
	snap := p.snapshot.Load()
	if snap == nil {
		return RouteTestResult{Reason: "no routing configuration loaded"}
	}
	group := snap.GroupByModel(model)
	result := RouteTestResult{Source: "model"}
	var route *Route
	if group == nil {
		route = snap.MatchRoute(model, provider, virtualKeyID)
		if route == nil {
			return RouteTestResult{Reason: "no group or route matched"}
		}
		group = snap.Groups[route.TargetGroupID]
		if group == nil {
			return RouteTestResult{Reason: "route targets a missing group"}
		}
		result.Source = "route"
		result.RouteID = route.ID
		result.RouteName = route.Name
	}
	result.Matched = true
	result.GroupID = group.ID
	result.GroupName = group.Name
	result.ModelName = group.ModelName
	result.Strategy = group.Strategy
	result.Enabled = group.Enabled
	ordered := make([]Member, 0, len(group.Members))
	for _, member := range group.Members {
		if member.Enabled {
			ordered = append(ordered, member)
		}
	}
	sort.SliceStable(ordered, func(a, b int) bool { return ordered[a].Position < ordered[b].Position })
	for _, member := range ordered {
		result.OrderedMembers = append(result.OrderedMembers, MemberView{
			Provider: member.Provider,
			Model:    member.Model,
			Weight:   member.Weight,
			Position: member.Position,
		})
	}
	if len(ordered) > 0 {
		result.SelectedProvider = ordered[0].Provider
		result.SelectedModel = ordered[0].Model
	}
	if !group.Enabled {
		result.Reason = "group is disabled"
	}
	return result
}

// ModelNameTaken reports whether another group already owns a model name key.
func (p *RoutingPlugin) ModelNameTaken(modelName, excludeGroupID string) bool {
	snap := p.snapshot.Load()
	if snap == nil {
		return false
	}
	group, ok := snap.ByModelKey[configstoreTables.NormalizeModelNameKey(modelName)]
	if !ok {
		return false
	}
	return group.ID != excludeGroupID
}

// GroupModels advertises enabled groups' virtual model names on /v1/models.
func (p *RoutingPlugin) GroupModels() []schemas.Model {
	snap := p.snapshot.Load()
	if snap == nil {
		return nil
	}
	owner := "bifrost-routing"
	models := make([]schemas.Model, 0, len(snap.Groups))
	for _, group := range snap.Groups {
		if !group.Enabled {
			continue
		}
		description := group.Description
		models = append(models, schemas.Model{
			ID:              group.ModelName,
			Name:            &group.Name,
			OwnedBy:         &owner,
			Description:     &description,
			ContextLength:   group.ModelContext,
			MaxOutputTokens: group.MaxOutputTokens,
		})
	}
	return models
}
