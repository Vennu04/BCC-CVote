import { useState, useEffect, useCallback, useRef } from "react";
import api from "../utils/api";
import toast from "react-hot-toast";
import { readAuctionStream } from "../utils/liveStream";

const POLL_INTERVAL_MS = 2500;
// After a failed live stream, refresh by polling for this long, then try the
// stream again.
const STREAM_RETRY_MS = 30000;

export function useAuction(auctionId) {
  const [auction, setAuction] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  // 403/404 on the auction itself: the link is fine but this account can't
  // see it (e.g. an old WhatsApp link to someone else's auction) or it no
  // longer exists. Retrying can't fix either, so polling stops instead of
  // hitting the server — and toasting — every 2.5 s forever.
  const [blocked, setBlocked] = useState(null);
  const [bidding, setBidding] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [freePicking, setFreePicking] = useState(null);
  const [sendingChat, setSendingChat] = useState(false);
  const hasLoadedOnce = useRef(false);
  // "live" while the push stream is connected, "polling" while falling back.
  const [connection, setConnection] = useState("connecting");
  // Server clock minus this device's clock, so countdowns agree on every phone.
  const clockOffset = useRef(0);
  const receive = useCallback((data) => {
    if (data?.server_now_iso) clockOffset.current = Date.parse(data.server_now_iso) - Date.now();
    setAuction(data);
  }, []);

  const fetchAuction = useCallback(async () => {
    if (!auctionId) return;
    try {
      const res = await api.get(`/auction/${auctionId}`);
      receive(res.data);
      setError(false);
      hasLoadedOnce.current = true;
    } catch (err) {
      const status = err.response?.status;
      if (!hasLoadedOnce.current && (status === 403 || status === 404)) {
        setBlocked(status === 403 ? "forbidden" : "not_found");
        return;
      }
      // Only surface a toast/error state for the first (pre-load) failure —
      // once the auction has loaded once, a single missed poll tick during
      // live bidding shouldn't interrupt captains with noise every 2.5s.
      if (!hasLoadedOnce.current) {
        toast.error(err.response?.data?.error || "Failed to load auction");
        setError(true);
      }
    } finally {
      setLoading(false);
    }
  }, [auctionId, receive]);

  useEffect(() => { fetchAuction(); }, [fetchAuction]);

  // Live sync: a pushed stream of updates (instant for everyone), falling
  // back to polling every 2.5 s whenever the stream can't be opened, and
  // trying the stream again every 30 s.
  useEffect(() => {
    if (!auctionId || blocked) return undefined;
    let stopped = false;
    let controller = null;
    let poll = null;
    let retry = null;

    const startPolling = () => {
      if (stopped) return;
      setConnection("polling");
      if (!poll) poll = setInterval(fetchAuction, POLL_INTERVAL_MS);
      retry = setTimeout(connect, STREAM_RETRY_MS);
    };
    const stopPolling = () => { clearInterval(poll); poll = null; };

    async function connect() {
      if (stopped) return;
      if (typeof ReadableStream === "undefined" || typeof TextDecoder === "undefined") return startPolling();
      controller = new AbortController();
      let gotData = false;
      try {
        await readAuctionStream(auctionId, {
          signal: controller.signal,
          onAuction: (data) => {
            if (!gotData) { gotData = true; stopPolling(); setConnection("live"); }
            receive(data);
          },
          onGone: () => { stopped = true; setBlocked("not_found"); },
        });
        // Normal end (the server closes streams every few minutes) — reconnect.
        if (!stopped) setTimeout(connect, gotData ? 0 : 3000);
      } catch (err) {
        if (stopped || err.name === "AbortError") return;
        if (err.status === 401) {
          sessionStorage.removeItem("bcc_token");
          sessionStorage.removeItem("bcc_user");
          window.location.href = "/login";
          return;
        }
        startPolling();
      }
    }
    connect();
    return () => {
      stopped = true;
      controller?.abort();
      stopPolling();
      clearTimeout(retry);
    };
  }, [auctionId, fetchAuction, blocked, receive]);

  const placeBid = async (amount) => {
    // Same lesson as dropCurrentPlayer below: a successful bid used to give
    // zero confirmation beyond the on-screen bid amount quietly updating.
    // Real live-auction feedback: a captain who bids, doesn't notice that
    // subtle change, and clicks "Place Bid" again gets rejected with "You
    // already have the highest bid" -- correct behavior (can't bid against
    // yourself), but reads as the button not working the first time, when
    // it actually did. A toast on success makes that unmistakable.
    setBidding(true);
    try {
      await api.post(`/auction/${auctionId}/bid`, { amount });
      toast.success(`Bid placed: ${amount}`, { duration: 3000 });
      await fetchAuction();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to place bid");
    } finally {
      setBidding(false);
    }
  };

  const dropCurrentPlayer = async () => {
    // Still no confirm() prompt -- "not interested" stays a single instant
    // click. Every outcome now gets *some* acknowledgment -- including the
    // plain "Dropped" case, which earlier today was left silent on the
    // theory that "someone else's bid is still standing" needed no
    // confirming. Real live-auction data proved that wrong: the backend
    // only ever returns plain "Dropped" when NO ONE has bid on this player
    // yet (the moment either side bids, or the other captain has already
    // passed, this hits a different branch below) -- meaning it's always
    // the "you passed, now waiting on the other captain" state, and with
    // nothing else on screen changing, real captains clicked Drop 2-6 times
    // in a row on the exact same still-current player, not realizing their
    // first click had already registered.
    setDropping(true);
    try {
      const res = await api.post(`/auction/${auctionId}/drop`);
      const message = res.data?.message;
      if (message === "Sold") {
        // From the dropper's own POV "Sold" always means the other
        // captain — you can only ever see this response for a player you
        // just passed on, never one you were winning.
        toast("Sold to the other captain", { duration: 5000 });
      } else if (message === "Dropped") {
        toast("Passed — waiting on the other captain", { duration: 4000, icon: "⏳" });
      } else if (message) {
        toast(message, { duration: 5000 });
      }
      await fetchAuction();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to drop");
    } finally {
      setDropping(false);
    }
  };

  const freePick = async (playerId) => {
    setFreePicking(playerId);
    try {
      await api.post(`/auction/${auctionId}/free-pick`, { player_id: playerId });
      toast.success("Player picked for free!");
      await fetchAuction();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to free-pick player");
    } finally {
      setFreePicking(null);
    }
  };

  const sendChatMessage = async (text) => {
    setSendingChat(true);
    try {
      await api.post(`/auction/${auctionId}/chat`, { message: text });
      await fetchAuction();
    } catch (err) {
      toast.error(err.response?.data?.error || "Failed to send message");
    } finally {
      setSendingChat(false);
    }
  };

  const sendReaction = async (emoji) => {
    try {
      await api.post(`/auction/${auctionId}/react`, { emoji });
    } catch (err) {
      if (err.response?.status === 429) toast("Easy — one reaction at a time 🙂");
    }
  };

  return {
    auction, loading, error, blocked, bidding, dropping, freePicking, sendingChat,
    placeBid, dropCurrentPlayer, freePick, sendChatMessage, sendReaction, refetch: fetchAuction,
    connection, clockOffset,
  };
}
