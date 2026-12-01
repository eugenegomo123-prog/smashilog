import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api } from "../api";
import { Icon } from "../ui/Icon";
import { ListSkeleton } from "../ui/Skeleton";
import { BestieRival, RecordRow, OpponentLevelStrip, type PartnerStatsData } from "../partnerStats";

// The full partner/opponent breakdown -- reached from the "Show all" link on
// PlayerHome's Stats tab. Bestie and Rival again at the top, then the complete
// win-rate-by-partner list (the tab itself only shows Bestie), the
// opponent-level strip and every head-to-head record. Kept as its own
// page/route (rather than an inline expand) so that preview stays short
// regardless of how many sessions someone's played.
export default function PartnerStatsPage() {
  const navigate = useNavigate();
  const [stats, setStats] = useState<PartnerStatsData | null>(null);

  useEffect(() => {
    if (!api.isPlayerLoggedIn()) {
      navigate("/login");
      return;
    }
    api.getPartnerStats().then(setStats);
  }, []);

  if (!api.isPlayerLoggedIn()) return null;

  const empty = stats && stats.partners.length === 0 && stats.opponentLevels.length === 0 && stats.headToHead.length === 0;

  return (
    <div className="screen">
      <Link className="back-link" to="/me">
        <Icon name="chevron-left" size={16} />
        Back
      </Link>
      <div className="brand">
        <h1>Partner &amp; opponent stats</h1>
      </div>

      {stats === null && <ListSkeleton rows={4} />}
      {empty && <div className="empty-state">No completed matches yet.</div>}

      {stats && !empty && (
        <div className="stack">
          <BestieRival stats={stats} />

          {stats.partners.length > 0 && (
            <div>
              <h3 className="section-title">Win rate by partner</h3>
              <div className="record-list">
                {stats.partners.map((p, i) => (
                  <RecordRow
                    key={p.name}
                    rank={i + 1}
                    label={p.name}
                    wins={p.wins}
                    losses={p.losses}
                    gamesPlayed={p.gamesPlayed}
                  />
                ))}
              </div>
            </div>
          )}

          <OpponentLevelStrip opponentLevels={stats.opponentLevels} />

          {stats.headToHead.length > 0 && (
            <div>
              <h3 className="section-title">Head-to-head records</h3>
              <div className="record-list">
                {stats.headToHead.map((h, i) => (
                  <RecordRow
                    key={h.name}
                    rank={i + 1}
                    label={h.name}
                    wins={h.wins}
                    losses={h.losses}
                    gamesPlayed={h.gamesPlayed}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
