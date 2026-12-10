import ShepherdKit

/// #4103: a standalone labeled issue the drain would start next while every agent slot is taken.
/// The server owns the order (`standaloneNext`) and the shared slot count; nothing is re-planned here.
public enum DrainSlotWait {
    public static func waiting(_ drain: [DrainStatus], repoPath: String, issue: Int) -> Bool {
        guard let summary = drain.first(where: { $0.repoPath == repoPath })?.runSummary,
              summary.standaloneNext?.contains(issue) == true else { return false }
        return summary.slots.used >= summary.slots.max
    }
}
