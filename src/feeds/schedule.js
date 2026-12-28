const minute = 60000
export const refreshIntervals = ['adaptive', '5', '15', '30']

// A short burst or a single overnight gap shouldn't dictate the interval.
function publicationInterval(items, now, previous, changed) {
    const times = [
        ...new Set(
            items
                .map((item) => item.date?.getTime())
                .filter((time) => time > 0 && time <= now),
        ),
    ]
        .sort((a, b) => b - a)
        .slice(0, 13)
    const gaps = times
        .slice(1)
        .map((time, i) => (times[i] - time) / minute)
        .sort((a, b) => a - b)
    const typical = gaps[Math.floor(gaps.length / 2)]
    const age = times.length ? (now - times[0]) / minute : 0
    const minimum =
        age > 7 * 1440 ? 180 : age > 2 * 1440 ? 60 : age > 360 ? 30 : 5
    if (typical !== undefined) return Math.max(minimum, cadence(typical))
    // Undated feeds can still provide a signal across successful checks.
    if (changed && previous?.newAt && now > previous.newAt) {
        const gap = (now - previous.newAt) / minute
        return Math.max(minimum, cadence(gap))
    }
    return Math.max(minimum, validInterval(previous?.intervalMinutes) ?? 15)
}

function cadence(gap) {
    if (gap <= 15) return 5
    if (gap <= 120) return 15
    if (gap <= 1440) return 30
    return 120
}

function validInterval(value) {
    return Number.isInteger(value) && value >= 5 && value <= 180 ? value : null
}

function count(value) {
    return Number.isInteger(value) && value > 0 ? Math.min(value, 12) : 0
}

export function timing(previous, items, checkedAt, changed) {
    if (!items)
        return {
            failures: count(previous?.failures) + 1,
            quietChecks: count(previous?.quietChecks),
            intervalMinutes: validInterval(previous?.intervalMinutes) ?? 15,
        }
    return {
        failures: 0,
        quietChecks: changed ? 0 : count(previous?.quietChecks) + 1,
        intervalMinutes: publicationInterval(
            items,
            checkedAt,
            previous,
            changed,
        ),
    }
}

export function nextCheck(snapshot, settings, now) {
    if (!settings.autoRefreshFeeds) return null
    if (
        !snapshot ||
        !Number.isFinite(snapshot.attemptedAt) ||
        // Clocks in separate tabs may be rounded differently. Only treat
        // a substantial clock rollback as an expired deadline.
        snapshot.attemptedAt >= now + minute
    )
        return now
    const interval = settings.refreshInterval
    let minutes = 5
    if (interval === 'adaptive') {
        const base =
            validInterval(snapshot.intervalMinutes) ??
            publicationInterval(snapshot.items, snapshot.attemptedAt)
        minutes = Math.min(
            180,
            base * 2 ** Math.floor(count(snapshot.quietChecks) / 3),
        )
    } else if (refreshIntervals.includes(interval)) minutes = Number(interval)
    if (snapshot.error) {
        const failures = Math.max(1, count(snapshot.failures))
        minutes = Math.min(
            180,
            (interval === 'adaptive' ? 5 : minutes) * 2 ** (failures - 1),
        )
    }
    return snapshot.attemptedAt + minutes * minute
}
