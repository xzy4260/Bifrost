package routing

import (
	"container/list"
	"math/rand"
	"sort"
	"sync"
	"time"
)

const (
	stickyLRUCapacity    = 50000
	cooldownCapacity     = 10000
	decisionRingCapacity = 500
	probeLease           = 30 * time.Second
)

// stickyEntry binds a hashed session key to the member that actually served it.
type stickyEntry struct {
	key       string
	memberKey string
	expires   time.Time
}

// cooldownEntry records why a member is temporarily out of rotation.
type cooldownEntry struct {
	until    time.Time
	failures int
	reason   string
}

// Decision is one request's routing outcome, kept in a bounded ring for the
// overview dashboard. Statistics are node-local by design (see the design doc).
type Decision struct {
	RequestID        string    `json:"request_id"`
	Time             time.Time `json:"time"`
	GroupID          string    `json:"group_id"`
	GroupName        string    `json:"group_name"`
	RequestedModel   string    `json:"requested_model"`
	Strategy         string    `json:"strategy"`
	ClientIP         string    `json:"client_ip,omitempty"`
	UserAgent        string    `json:"user_agent,omitempty"`
	SelectedProvider string    `json:"selected_provider"`
	SelectedModel    string    `json:"selected_model"`
	ServedProvider   string    `json:"served_provider,omitempty"`
	ServedModel      string    `json:"served_model,omitempty"`
	SelectedKeyID    string    `json:"selected_key_id,omitempty"`
	SelectedKeyName  string    `json:"selected_key_name,omitempty"`
	StickyHit        bool      `json:"sticky_hit"`
	StickyEligible   bool      `json:"sticky_eligible"`
	Attempts         int       `json:"attempts"`
	Status           string    `json:"status"`
	ErrorClass       string    `json:"error_class,omitempty"`
}

// Stats are node-local counters since process start.
type Stats struct {
	Requests     int64 `json:"requests"`
	Successes    int64 `json:"successes"`
	Failures     int64 `json:"failures"`
	StickyHits   int64 `json:"sticky_hits"`
	StickyMisses int64 `json:"sticky_misses"`
}

type groupState struct {
	version uint64
	cursor  uint32
	swrr    map[string]float64
}

// Runtime holds node-local request state: cursors, SWRR budgets, session
// affinities, cooldowns and the decision ring.
type Runtime struct {
	mu sync.Mutex

	groups map[string]*groupState
	probes map[string]time.Time

	sticky     map[string]*list.Element
	stickyList *list.List

	cooldowns map[string]*cooldownEntry

	decisions map[string]*Decision
	order     []string

	stats Stats

	// change carries a coalesced wake-up to dashboard streams. It is buffered
	// so recording a decision never blocks on a slow reader.
	change chan struct{}
}

func newRuntime() *Runtime {
	return &Runtime{
		groups:     make(map[string]*groupState),
		probes:     make(map[string]time.Time),
		sticky:     make(map[string]*list.Element),
		stickyList: list.New(),
		cooldowns:  make(map[string]*cooldownEntry),
		decisions:  make(map[string]*Decision),
		change:     make(chan struct{}, 1),
	}
}

// Changes returns the channel that signals dashboard readers that runtime
// state moved. The signal is level-triggered: readers should take a snapshot.
func (rt *Runtime) Changes() <-chan struct{} {
	return rt.change
}

// NotifyChange wakes dashboard readers after a configuration reload.
func (rt *Runtime) NotifyChange() {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.notifyLocked()
}

// notifyLocked publishes a wake-up without blocking. Callers hold rt.mu.
func (rt *Runtime) notifyLocked() {
	select {
	case rt.change <- struct{}{}:
	default:
	}
}

// Selection is the ordered set of members a request should attempt.
type Selection struct {
	Members   []Member
	StickyHit bool
	Degraded  bool
}

// stateFor returns the group's mutable state, resetting it when the group's
// configuration version changed (members added/removed, weights changed).
func (rt *Runtime) stateFor(g *Group) *groupState {
	st, ok := rt.groups[g.ID]
	if !ok || st.version != g.ConfigVersion {
		st = &groupState{version: g.ConfigVersion, swrr: make(map[string]float64)}
		rt.groups[g.ID] = st
		rt.dropStickyForGroupLocked(g.ID)
	}
	return st
}

// DropGroup removes a group's runtime state.
func (rt *Runtime) DropGroup(groupID string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	delete(rt.groups, groupID)
	delete(rt.probes, groupID)
	rt.dropStickyForGroupLocked(groupID)
	for key := range rt.cooldowns {
		if hasGroupPrefix(key, groupID) {
			delete(rt.cooldowns, key)
		}
	}
}

func (rt *Runtime) dropStickyForGroupLocked(groupID string) {
	prefix := groupID + "|"
	for key, el := range rt.sticky {
		entry := el.Value.(*stickyEntry)
		if len(key) >= len(prefix) && key[:len(prefix)] == prefix {
			rt.stickyList.Remove(el)
			delete(rt.sticky, entry.key)
		}
	}
}

func (rt *Runtime) isCoolingLocked(memberKey string, now time.Time) bool {
	entry, ok := rt.cooldowns[memberKey]
	if !ok {
		return false
	}
	if now.After(entry.until) {
		delete(rt.cooldowns, memberKey)
		return false
	}
	return true
}

// Select resolves the ordered attempt list for a group.
func (rt *Runtime) Select(g *Group, candidates []Member, sessionKey string, now time.Time) (Selection, bool) {
	rt.mu.Lock()
	defer rt.mu.Unlock()

	st := rt.stateFor(g)
	healthy := make([]Member, 0, len(candidates))
	for _, member := range candidates {
		if !rt.isCoolingLocked(member.Key(), now) {
			healthy = append(healthy, member)
		}
	}

	if len(healthy) == 0 {
		if len(candidates) == 0 {
			return Selection{}, false
		}
		// Every member is cooling. Allow a single in-flight probe against the
		// member whose cooldown expires first instead of stampeding the
		// upstream with every concurrent request.
		if until, probing := rt.probes[g.ID]; probing && now.Before(until) {
			return Selection{}, false
		}
		probe := candidates[0]
		for _, member := range candidates[1:] {
			if rt.expiryLocked(member.Key()).Before(rt.expiryLocked(probe.Key())) {
				probe = member
			}
		}
		rt.probes[g.ID] = now.Add(probeLease)
		ordered := []Member{probe}
		rest := make([]Member, 0, len(candidates)-1)
		for _, member := range candidates {
			if member.Key() != probe.Key() {
				rest = append(rest, member)
			}
		}
		sort.SliceStable(rest, func(a, b int) bool {
			return rt.expiryLocked(rest[a].Key()).Before(rt.expiryLocked(rest[b].Key()))
		})
		return Selection{Members: append(ordered, rest...), Degraded: true}, true
	}

	// Sticky affinity wins over the strategy as long as the member is healthy.
	if g.StickyEnabled && sessionKey != "" {
		if member, ok := rt.stickyMemberLocked(sessionKey, healthy, now); ok {
			ordered := make([]Member, 0, len(healthy))
			ordered = append(ordered, member)
			for _, m := range healthy {
				if m.Key() != member.Key() {
					ordered = append(ordered, m)
				}
			}
			return Selection{Members: ordered, StickyHit: true}, true
		}
	}

	ordered := make([]Member, len(healthy))
	copy(ordered, healthy)
	sort.SliceStable(ordered, func(a, b int) bool { return ordered[a].Position < ordered[b].Position })

	switch g.Strategy {
	case configStrategyRoundRobin:
		if len(ordered) > 1 {
			idx := int(st.cursor % uint32(len(ordered)))
			rotated := append(append([]Member{}, ordered[idx:]...), ordered[:idx]...)
			ordered = rotated
			st.cursor++
		}
	case configStrategyRandom:
		rand.Shuffle(len(ordered), func(a, b int) { ordered[a], ordered[b] = ordered[b], ordered[a] })
	case configStrategyWeighted:
		primary := rt.swrrLocked(st, ordered)
		reordered := []Member{primary}
		for _, member := range ordered {
			if member.Key() != primary.Key() {
				reordered = append(reordered, member)
			}
		}
		ordered = reordered
	default: // ordered
	}

	return Selection{Members: ordered}, true
}

func (rt *Runtime) expiryLocked(memberKey string) time.Time {
	if entry, ok := rt.cooldowns[memberKey]; ok {
		return entry.until
	}
	return time.Time{}
}

// swrrLocked runs one smooth-weighted-round-robin step.
func (rt *Runtime) swrrLocked(st *groupState, members []Member) Member {
	total := 0.0
	for _, member := range members {
		weight := member.Weight
		if weight <= 0 {
			weight = 0.1
		}
		st.swrr[member.Key()] += weight
		total += weight
	}
	var selected Member
	best := -1.0
	for _, member := range members {
		cur := st.swrr[member.Key()]
		if cur > best {
			best = cur
			selected = member
		}
	}
	st.swrr[selected.Key()] -= total
	return selected
}

func (rt *Runtime) stickyMemberLocked(sessionKey string, candidates []Member, now time.Time) (Member, bool) {
	el, ok := rt.sticky[sessionKey]
	if !ok {
		return Member{}, false
	}
	entry := el.Value.(*stickyEntry)
	if now.After(entry.expires) {
		rt.stickyList.Remove(el)
		delete(rt.sticky, sessionKey)
		return Member{}, false
	}
	for _, member := range candidates {
		if member.Key() == entry.memberKey {
			rt.stickyList.MoveToFront(el)
			return member, true
		}
	}
	// The bound member is no longer part of the group (or is cooling): drop the
	// binding so the next request binds to whatever serves it.
	rt.stickyList.Remove(el)
	delete(rt.sticky, sessionKey)
	return Member{}, false
}

// BindSticky records that memberKey served sessionKey.
func (rt *Runtime) BindSticky(sessionKey, memberKey string, ttl time.Duration, now time.Time) {
	if sessionKey == "" {
		return
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if el, ok := rt.sticky[sessionKey]; ok {
		entry := el.Value.(*stickyEntry)
		entry.memberKey = memberKey
		entry.expires = now.Add(ttl)
		rt.stickyList.MoveToFront(el)
		rt.notifyLocked()
		return
	}
	entry := &stickyEntry{key: sessionKey, memberKey: memberKey, expires: now.Add(ttl)}
	rt.sticky[sessionKey] = rt.stickyList.PushFront(entry)
	for rt.stickyList.Len() > stickyLRUCapacity {
		last := rt.stickyList.Back()
		if last == nil {
			break
		}
		rt.stickyList.Remove(last)
		delete(rt.sticky, last.Value.(*stickyEntry).key)
	}
	rt.notifyLocked()
}

// SetCooldown puts a member out of rotation for d, growing the window on
// consecutive failures.
func (rt *Runtime) SetCooldown(memberKey string, d time.Duration, reason string, now time.Time) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	failures := 1
	entry, ok := rt.cooldowns[memberKey]
	if ok {
		failures = entry.failures + 1
	}
	if len(rt.cooldowns) >= cooldownCapacity {
		for key, candidate := range rt.cooldowns {
			if now.After(candidate.until) {
				delete(rt.cooldowns, key)
			}
		}
	}
	rt.cooldowns[memberKey] = &cooldownEntry{until: now.Add(d), failures: failures, reason: reason}
	rt.notifyLocked()
}

// ClearCooldown re-admits a member after a success.
func (rt *Runtime) ClearCooldown(memberKey string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if _, ok := rt.cooldowns[memberKey]; ok {
		delete(rt.cooldowns, memberKey)
		rt.notifyLocked()
	}
}

// Cooldowns returns memberKey -> (until, reason).
func (rt *Runtime) Cooldowns(groupID string, now time.Time) map[string]Cooldown {
	out := make(map[string]Cooldown)
	rt.mu.Lock()
	defer rt.mu.Unlock()
	prefix := groupID + "|"
	for key, entry := range rt.cooldowns {
		if now.After(entry.until) {
			delete(rt.cooldowns, key)
			continue
		}
		if hasGroupPrefix(key, groupID) {
			out[key[len(prefix):]] = Cooldown{Until: entry.until, Reason: entry.reason, Failures: entry.failures}
		}
	}
	return out
}

// Cooldown is the externally visible health state of a member.
type Cooldown struct {
	Until    time.Time `json:"until"`
	Reason   string    `json:"reason,omitempty"`
	Failures int       `json:"failures,omitempty"`
}

// StickyCount reports how many live session bindings the node holds.
func (rt *Runtime) StickyCount() int {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.stickyList.Len()
}

// StartDecision opens (or refreshes) the decision record for a request.
func (rt *Runtime) StartDecision(requestID string, now time.Time) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.stats.Requests++
	rt.notifyLocked()
	if requestID == "" {
		return
	}
	if d, ok := rt.decisions[requestID]; ok {
		d.Time = now
		return
	}
	d := &Decision{RequestID: requestID, Time: now, Status: "pending"}
	rt.decisions[requestID] = d
	rt.order = append(rt.order, requestID)
	for len(rt.order) > decisionRingCapacity {
		oldest := rt.order[0]
		rt.order = rt.order[1:]
		delete(rt.decisions, oldest)
	}
}

// UpdateDecision mutates the request's decision record.
func (rt *Runtime) UpdateDecision(requestID string, mutate func(*Decision)) {
	if requestID == "" {
		return
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if d, ok := rt.decisions[requestID]; ok {
		mutate(d)
		rt.notifyLocked()
	}
}

// RecordSuccess counts a successful request and marks its decision. Streaming
// responses run the post-hook once per chunk, so the request is counted only
// when its decision flips to success for the first time.
func (rt *Runtime) RecordSuccess(requestID, servedProvider, servedModel string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	d, ok := rt.decisions[requestID]
	if !ok || requestID == "" {
		return
	}
	if d.Status == "success" {
		return
	}
	rt.stats.Successes++
	d.Status = "success"
	d.ServedProvider = servedProvider
	d.ServedModel = servedModel
	d.ErrorClass = ""
	rt.notifyLocked()
}

// RecordFailure marks the request's decision failed without double counting:
// the request is counted once when it starts, and a later attempt that
// succeeds clears the error class.
func (rt *Runtime) RecordFailure(requestID, errorClass string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if d, ok := rt.decisions[requestID]; ok && d.Status != "success" {
		d.Status = "failed"
		d.ErrorClass = errorClass
		rt.notifyLocked()
	}
}

// RecordStickyHit counts a sticky hit/miss for the dashboard.
func (rt *Runtime) RecordSticky(hit bool) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if hit {
		rt.stats.StickyHits++
	} else {
		rt.stats.StickyMisses++
	}
	rt.notifyLocked()
}

// Decisions returns the ring newest first.
func (rt *Runtime) Decisions(limit int) []Decision {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if limit <= 0 || limit > len(rt.order) {
		limit = len(rt.order)
	}
	out := make([]Decision, 0, limit)
	for i := len(rt.order) - 1; i >= 0 && len(out) < limit; i-- {
		if d, ok := rt.decisions[rt.order[i]]; ok {
			out = append(out, *d)
		}
	}
	return out
}

// StatsSnapshot returns the node-local counters. Failures are derived from the
// request and success counters, so a request that retried into a success is
// not also counted as a failure.
func (rt *Runtime) StatsSnapshot() Stats {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	stats := rt.stats
	stats.Failures = stats.Requests - stats.Successes
	if stats.Failures < 0 {
		stats.Failures = 0
	}
	return stats
}

// FinishProbe releases a degraded-mode probe lease for the group.
func (rt *Runtime) FinishProbe(groupID string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	delete(rt.probes, groupID)
}

func hasGroupPrefix(key, groupID string) bool {
	prefix := groupID + "|"
	return len(key) >= len(prefix) && key[:len(prefix)] == prefix
}
