#ifndef KN_COST_PREDICTION_H
#define KN_COST_PREDICTION_H

enum { KN_COST_RING = 16, KN_COST_HORIZONS = 6 };

typedef struct {
    int tag, horizon;
    kn_input_t guarded, linear;
} kn_cost_sample;

typedef struct {
    kn_cost_sample pending[KN_COST_RING];
    int support[KN_COST_HORIZONS], advantage[KN_COST_HORIZONS];
} kn_cost_history;

static int kn_cost_clamp(int value) {
    return value < -83 ? -83 : value > 83 ? 83 : value;
}

static int kn_cost_same(const kn_input_t *a, const kn_input_t *b) {
    return a->buttons == b->buttons && a->lx == b->lx && a->ly == b->ly
        && a->cx == b->cx && a->cy == b->cy;
}

static void kn_cost_predict(kn_cost_history *history, int tag, const kn_input_t *last,
                            const kn_input_t *prev, const kn_input_t *old, kn_input_t *guess) {
    if (tag <= 0) return;
    kn_cost_sample *sample = &history->pending[tag % KN_COST_RING];
    sample->tag = 0;
    int age = tag - last->frame;
    int gap = last->frame - prev->frame;
    if (!old || age < 1 || age > KN_COST_HORIZONS || gap < 1 || gap > KN_COST_HORIZONS
        || old->frame != prev->frame - gap || old->buttons != prev->buttons
        || last->buttons != prev->buttons || guess->buttons != last->buttons
        || kn_cost_same(last, prev)) return;

    const int recent[] = {last->lx, last->ly, last->cx, last->cy};
    const int previous[] = {prev->lx, prev->ly, prev->cx, prev->cy};
    const int earlier[] = {old->lx, old->ly, old->cx, old->cy};
    int extrapolated[4];
    for (int axis = 0; axis < 4; ++axis) {
        int delta = recent[axis] - previous[axis];
        if (delta != previous[axis] - earlier[axis]) return;
        extrapolated[axis] = kn_cost_clamp(recent[axis] + delta * age / gap);
    }
    kn_input_t linear = *guess;
    linear.lx = extrapolated[0];
    linear.ly = extrapolated[1];
    linear.cx = extrapolated[2];
    linear.cy = extrapolated[3];
    if (kn_cost_same(guess, &linear)) return;
    int horizon = age - 1;
    *sample = (kn_cost_sample){tag, horizon, *guess, linear};
    if (history->support[horizon] >= 12 && history->advantage[horizon] >= 4)
        *guess = linear;
}

static void kn_cost_observe(kn_cost_history *history, int tag, int cost, const kn_input_t *actual) {
    kn_cost_sample *sample = &history->pending[tag % KN_COST_RING];
    if (tag <= 0 || sample->tag != tag) return;
    sample->tag = 0;
    int horizon = sample->horizon;
    if (history->support[horizon] == 96) {
        history->support[horizon] /= 2;
        history->advantage[horizon] /= 2;
    }
    ++history->support[horizon];
    history->advantage[horizon] += cost * (kn_cost_same(&sample->linear, actual)
                                          - kn_cost_same(&sample->guarded, actual));
}
#endif
