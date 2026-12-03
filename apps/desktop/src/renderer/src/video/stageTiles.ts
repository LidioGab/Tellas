export interface StageTile {
  participantId: string;
  kind: 'screen' | 'participant';
}

/** One person occupies one slot; a simultaneous camera gets the extra slot. */
export function buildStageTiles(
  participants: Array<{ id: string; cameraEnabled: boolean }>,
  screenParticipantIds: string[],
): StageTile[] {
  const screens = new Set(screenParticipantIds);
  const members = new Set<string>();
  const tiles: StageTile[] = [];
  for (const participant of participants) {
    if (members.has(participant.id)) continue;
    members.add(participant.id);
    if (screens.has(participant.id)) tiles.push({ participantId: participant.id, kind: 'screen' });
    if (!screens.has(participant.id) || participant.cameraEnabled) {
      tiles.push({ participantId: participant.id, kind: 'participant' });
    }
  }
  // A publication can arrive just before its member update.
  for (const id of screens) if (!members.has(id)) tiles.push({ participantId: id, kind: 'screen' });
  return tiles;
}
