/**
 * H.264 → RTP, RFC 6184 — the ~hundred lines that let raw NALUs reach a WebRTC track.
 *
 * werift terminates the peer (ICE, DTLS-SRTP) and accepts raw RTP on a track; what it does not do is
 * turn an Annex-B access unit into RTP packets. That is this file: split the AU into NALUs, send a
 * small one as a Single NAL Unit packet, fragment a big one as FU-A, and mark the last packet of the
 * AU so the receiver knows a frame is complete.
 *
 * `packetization-mode=1` (what the SDP advertises) allows exactly these two shapes — no STAP
 * aggregation is required, and none is produced: aggregation saves header bytes at the cost of a
 * failure mode where one lost packet takes several NALUs with it.
 */

/** Conservative payload budget: 1500 MTU minus IP/UDP/SRTP/RTP overheads, rounded down hard. */
export const MAX_PAYLOAD = 1200;

/** Split an Annex-B buffer into NALUs, tolerating both 3- and 4-byte start codes. */
export function naluns(annexB: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let start = -1;
  for (let i = 0; i + 3 <= annexB.length; i++) {
    const isStart =
      annexB[i] === 0 &&
      annexB[i + 1] === 0 &&
      (annexB[i + 2] === 1 || (annexB[i + 2] === 0 && annexB[i + 3] === 1));
    if (!isStart) continue;
    const codeLen = annexB[i + 2] === 1 ? 3 : 4;
    if (start >= 0) out.push(annexB.subarray(start, i));
    start = i + codeLen;
    i += codeLen - 1;
  }
  if (start >= 0 && start < annexB.length) out.push(annexB.subarray(start));
  return out.filter((n) => n.length > 0);
}

/**
 * One access unit → RTP payloads, in send order.
 *
 * Payloads, not packets: sequence numbers, SSRC and SRTP belong to the track that sends them. The
 * `last` flag on the final payload is what becomes the RTP marker bit — end of the frame.
 */
export function packetize(au: Buffer, maxPayload = MAX_PAYLOAD): { payload: Buffer; last: boolean }[] {
  const units = naluns(au);
  const out: { payload: Buffer; last: boolean }[] = [];

  for (const [index, nalu] of units.entries()) {
    const isLastNalu = index === units.length - 1;

    if (nalu.length <= maxPayload) {
      out.push({ payload: nalu, last: isLastNalu });
      continue;
    }

    // FU-A: the NALU header is replaced by an FU indicator + FU header, and the body is sliced.
    const header = nalu[0]!;
    const indicator = (header & 0xe0) | 28; // keep NRI, type = 28 (FU-A)
    let offset = 1;
    while (offset < nalu.length) {
      const chunk = nalu.subarray(offset, offset + maxPayload - 2);
      const isFirst = offset === 1;
      offset += chunk.length;
      const isEnd = offset >= nalu.length;
      const fuHeader = (isFirst ? 0x80 : 0) | (isEnd ? 0x40 : 0) | (header & 0x1f);
      out.push({
        payload: Buffer.concat([Buffer.from([indicator, fuHeader]), chunk]),
        last: isLastNalu && isEnd,
      });
    }
  }
  return out;
}
