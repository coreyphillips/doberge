import { encoding, lightning, rfq, TapError } from 'doberge';
import { HELD } from './lightning-asset-era';
import { carrierMsat } from './lightning-carrier';
import {
	conversionMarkerOf,
	conversionRoomOf
} from './lightning-conversion-quote';
import type {
	IAssetConversionParentFacts,
	IAssetConversionTerms,
	IAssetConversionTermsContext,
	OpeningRole
} from './lightning-engine';
import { payoutFloorSats } from './lightning-dual-funding-data';
import { refuseFor } from './lightning-conversion-reasons';
import { BeignetLightningErrorCode } from './lightning-errors';
import type { AssetProfileChannelView } from './lightning-profile-view';

/*
 * The terms of a conversion (beignet#2151), built alike on both hosts from
 * the quote both books hold and the engine's facts, so the taker's start
 * and the giver's rebuild give the same canonical bytes.
 */

/**
 * The weight the fee a conversion's taker pays is priced at: the shared
 * input, six wallet coins and four outputs, with room. The charge is flat:
 * the taker pays it whatever the funding weighs, and the giver keeps it
 * less the fee it pays.
 */
export const CONVERSION_FEE_WEIGHT = 3_000;
/**
 * The asset payments in a row a conversion to an asset keeps Bitcoin for:
 * a chosen number. Ten asset HTLCs, each sent once the last has
 * settled, and each settled one moving its carrier to the payee for good,
 * so the side that holds units keeps ten carriers above its reserve. Both
 * hosts build the terms alike, so after a release a change of this trade
 * rule needs a terms version or a negotiated bit.
 */
export const CONVERSION_PAYMENT_ROOM = 10;
/**
 * A conversion to an asset keeps back the fee of one conversion to bitcoin at
 * its own feerate, but at most this part of what is left to trade: a tenth.
 * So the side that spends every unit can still pay its way back. A trade rule
 * as the one above.
 */
const WAY_BACK_PART = 10n;
/** The lock depth every conversion of this version names. */
export const CONVERSION_LOCK_DEPTH = 3;

/** What `conversionTermsOf` and the two members refuse with. */
export const CONVERSION_TERMS_TEXTS = {
	nothing: 'Asset conversion has nothing to trade',
	/** To bitcoin: the units, and the bitcoin above what the channel keeps, are worth less than the fee. */
	feeShort: 'Asset conversion has too little to pay its fee',
	exceeds: 'Asset conversion exceeds its quote',
	balances: 'Asset conversion parent balances do not add up',
	reserve: "Asset conversion would breach the quote giver's reserve",
	tooMany:
		'Asset conversion quote and its room to be paid pass the most units an amount holds',
	several: 'Asset conversion of several issuances needs a later version',
	another: 'Asset conversion quote names another asset',
	ledger: "Asset conversion host ledger is not at the parent's state",
	/** Of the terms of a start whose caller named what it gives. */
	confirmed: 'Asset conversion would give another amount than was confirmed'
} as const;

const refuse = (text: string): never => {
	throw new TapError(BeignetLightningErrorCode.ConversionRefused, text);
};

/** The most units an amount holds: a u64. */
const MOST_UNITS = 0xffff_ffff_ffff_ffffn;

/** The flat fee `B` in sats a conversion at `feeratePerKw` charges its taker. */
export const conversionFeeSats = (feeratePerKw: number): bigint =>
	(BigInt(feeratePerKw) * BigInt(CONVERSION_FEE_WEIGHT) + 999n) / 1000n;

/** A taproot commitment's weight with no HTLC output, as the engine prices it. */
const COMMITMENT_WEIGHT = 968;
/** The weight each untrimmed HTLC output adds to it. */
const HTLC_OUTPUT_WEIGHT = 172;
/** The two anchors' value in sats, which the opener pays. */
const ANCHORS_SATS = 660n;

type KeepFacts = Pick<
	IAssetConversionParentFacts,
	'dustLimitSats' | 'commitmentFeeratePerKw'
>;

/** The larger of the two sides' dust limits, in sats. */
const largerDust = (facts: KeepFacts): bigint =>
	[facts.dustLimitSats.opener, facts.dustLimitSats.acceptor]
		.map(BigInt)
		.reduce((a, b) => (a > b ? a : b));

/**
 * What the opener pays of a commitment with `htlcs` untrimmed HTLCs, in
 * sats: its fee and the two anchors, as the engine's final reserve check
 * prices a taproot commitment, the summed weight floored once.
 */
export const openerCostSats = (feeratePerKw: number, htlcs: number): bigint =>
	BigInt(
		Math.floor(
			((COMMITMENT_WEIGHT + HTLC_OUTPUT_WEIGHT * htlcs) * feeratePerKw) / 1000
		)
	) + ANCHORS_SATS;

/** The revoked payout floor at a commitment feerate, in sats. */
const carrierFloorSats = (feeratePerKw: number): bigint =>
	BigInt(payoutFloorSats(Math.ceil(feeratePerKw / 250), true));

/**
 * The msat a side keeps at capacity `capacitySats`: the reserve its own
 * engine keeps (`v2ReserveWeKeep`: a hundredth, at least 546 sats and the
 * larger dust limit) and, for the opener, the candidate's commitment fee
 * with one untrimmed HTLC and its two anchors, as the engine's final
 * reserve check prices a taproot commitment. One HTLC's weight lets it
 * send, or take, one payment at a time: a settled HTLC's weight comes back
 * to it.
 *
 * With `assetCarrier`, the side holds units on an asset candidate: its
 * reserve is at least what the host's carrier rule asks of the output that
 * carries them, `payoutFloorSats` at the commitment feerate in the revoked
 * form, which is never below the delayed one. A smaller carrier could not
 * pay its own recovery, and the host would refuse to sign the candidate's
 * exits and every later round over it; the engine's own carrier check asks
 * only the dust limit. On top of that reserve, never inside its max, it
 * keeps the room for `CONVERSION_PAYMENT_ROOM` asset payments in a row:
 * that many carriers at the larger dust limit, each of which a settled
 * payment moves to the payee. So after the last of them the output still
 * pays its recovery, and the engine still admits each add.
 */
export const conversionKeepMsat = (
	opener: boolean,
	capacitySats: bigint,
	facts: KeepFacts,
	assetCarrier = false
): bigint => {
	const dust = largerDust(facts);
	let reserve = capacitySats / 100n;
	if (reserve < 546n) reserve = 546n;
	if (dust > reserve) reserve = dust;
	let room = 0n;
	if (assetCarrier) {
		const floor = carrierFloorSats(facts.commitmentFeeratePerKw);
		if (floor > reserve) reserve = floor;
		room = BigInt(CONVERSION_PAYMENT_ROOM) * (carrierMsat(dust) / 1000n);
	}
	const cost = opener ? openerCostSats(facts.commitmentFeeratePerKw, 1) : 0n;
	return 1000n * (reserve + room + cost);
};

/**
 * The msat a side holds at least before a conversion of its channel starts,
 * at capacity `capacitySats`: the channel's reserve and, for the opener, the
 * commitment's fee with no HTLC and its two anchors, as both engines check
 * the parent. The reserve is the larger of the two sides' rules, since a
 * start needs both engines to pass.
 */
export const conversionReserveMsat = (
	opener: boolean,
	capacitySats: bigint,
	facts: KeepFacts
): bigint => {
	const dust = largerDust(facts);
	const least = [capacitySats / 100n, 546n, dust].reduce((a, b) =>
		a > b ? a : b
	);
	const cost = opener ? openerCostSats(facts.commitmentFeeratePerKw, 0) : 0n;
	return 1000n * (least + cost);
};

/**
 * How many more asset payments, one after the other, a side's bitcoin
 * carries: what it holds above `conversionKeepMsat`, whose room for payments
 * is counted in, by the carrier. The opener pays for a commitment with one
 * payment beside the `pending` ones. The engine refuses an add below the
 * reserve, and the host a round below the payout floor. It is never one too
 * many, and one too few only for a side that pays all its units at once: no
 * floor binds it then.
 */
export const paymentsLeft = (
	balanceMsat: bigint,
	opener: boolean,
	capacitySats: bigint,
	facts: KeepFacts,
	pending: number
): number => {
	const carrier = carrierMsat(largerDust(facts));
	const cost = (htlcs: number): bigint =>
		opener ? openerCostSats(facts.commitmentFeeratePerKw, htlcs) : 0n;
	const free =
		balanceMsat -
		conversionKeepMsat(opener, capacitySats, facts, true) +
		BigInt(CONVERSION_PAYMENT_ROOM) * carrier -
		1000n * (cost(pending + 1) - cost(1));
	return free > 0n ? Number(free / carrier) : 0;
};

/**
 * What a conversion to an asset trades of the msat that its taker has `left`
 * above what it keeps and the fee: all of it but the fee of one way back
 * (`WAY_BACK_PART`).
 */
const tradedOf = (left: bigint, feeMsat: bigint): bigint =>
	left - (feeMsat < left / WAY_BACK_PART ? feeMsat : left / WAY_BACK_PART);
/**
 * The msat that have to be left so, for the taker to give `sats` with the fee.
 * Units are whole: with no more it can still give less, by up to one unit's
 * worth.
 */
const leftFor = (sats: bigint, feeMsat: bigint): bigint => {
	// A part of a sat counts as a whole one.
	const gives = 1000n * sats - 999n;
	const traded = gives - feeMsat;
	if (traded <= 0n) return 0n;
	// From ten times the fee on, the way back keeps the fee and no part.
	return gives >= WAY_BACK_PART * feeMsat
		? gives
		: traded + (traded - 1n) / (WAY_BACK_PART - 1n);
};
/**
 * The msat that a side holds at the least before a conversion to an asset at
 * `feeratePerKw`, for it to give `sats` or to trade at all.
 */
export const conversionNeedsMsat = (
	opener: boolean,
	capacitySats: bigint,
	facts: KeepFacts,
	feeratePerKw: number,
	sats = 0n
): bigint => {
	const fee = 1000n * conversionFeeSats(feeratePerKw);
	return (
		conversionKeepMsat(opener, capacitySats, facts, true) +
		fee +
		leftFor(sats, fee)
	);
};
/**
 * The most that a conversion to an asset at `feeratePerKw` takes of a balance,
 * in sats, the fee included: up to one unit's worth more than its terms do.
 */
export const mostGiven = (
	balanceMsat: bigint,
	opener: boolean,
	capacitySats: bigint,
	facts: KeepFacts,
	feeratePerKw: number
): bigint => {
	const fee = 1000n * conversionFeeSats(feeratePerKw);
	const left =
		balanceMsat -
		conversionNeedsMsat(opener, capacitySats, facts, feeratePerKw);
	return left > 0n ? (tradedOf(left, fee) + fee + 999n) / 1000n : 0n;
};
/** What terms to an asset take from their taker, the fee included, in sats: a part of one counts as a whole one. */
export const takerGives = (
	{ balanceMsat }: Pick<IAssetConversionParentFacts, 'balanceMsat'>,
	{ giver, firstCommitment }: IAssetConversionTerms
): bigint => {
	const taker = other(giver);
	const msat =
		BigInt(balanceMsat[taker]) - BigInt(firstCommitment.balanceMsat[taker]);
	return (msat + 999n) / 1000n;
};

/** What `units` whole units are worth at `rate`, in msat, as the protocol rounds. */
export const unitsWorthMsat = (units: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);

/**
 * The most whole units worth no more than `limitMsat` at `rate`; 0 when
 * the limit is below 0. The worth rounds down, so the count starts at the
 * units the limit comes to and steps up, doubling, then halving.
 */
export const mostUnitsWithin = (
	limitMsat: bigint,
	rate: rfq.FixedPoint
): bigint => {
	if (limitMsat < 0n) return 0n;
	const within = (units: bigint): boolean => {
		try {
			return unitsWorthMsat(units, rate) <= limitMsat;
		} catch {
			// Worth more than any amount: past the limit.
			return false;
		}
	};
	let low = rfq.scaleFixedPoint(
		rfq.milliSatoshiToUnits(limitMsat, rate),
		0
	).coefficient;
	let step = 1n;
	let high = low + step;
	while (within(high)) {
		low = high;
		step *= 2n;
		high = low + step;
	}
	while (high - low > 1n) {
		const middle = (low + high) / 2n;
		if (within(middle)) low = middle;
		else high = middle;
	}
	return low;
};

/** The engine's terms digest of canonical bytes: its domain, then the bytes. */
export const conversionTermsDigest = (bytes: string): Buffer =>
	encoding.sha256(
		Buffer.concat([
			Buffer.from('beignet/asset-conversion/terms/v1\0', 'ascii'),
			Buffer.from(bytes, 'utf8')
		])
	);

/**
 * What a to-bitcoin build reads of this side's channel ledger: the current
 * era's, an opening's or a conversion's.
 */
export interface ConversionLedger {
	/** This side's view of the channel's ledger; undefined when the store holds no asset era. */
	view: AssetProfileChannelView | undefined;
	/**
	 * The current era's seed state number, from the same era read as the
	 * view: `0n` for an opening, or with no era. With no round past the
	 * seed the ledger is at the seed's state, which at a converted era's
	 * seed N >= 1 is N, never 0.
	 */
	seed: bigint;
}

/**
 * To bitcoin, this side's ledger as the build reads it, refused in the
 * build's order: at the parent's state with one funding (the round head's
 * state, else the era's seed), not held, and holding exactly `assetId`.
 * The proposal reads it again.
 */
export const conversionLedgerAt = (
	ledger: ConversionLedger | undefined,
	stateNumber: string,
	assetId: Buffer
): AssetProfileChannelView => {
	const x = CONVERSION_TERMS_TEXTS;
	const view = ledger?.view;
	if (
		!view ||
		view.unreadable ||
		view.fundings.length !== 1 ||
		(view.head?.stateNumber ?? ledger!.seed) !== BigInt(stateNumber)
	)
		return refuse(x.ledger);
	// Held after the ledger check and before the issuances: the engine holds
	// the channel on this era's funding, and a conversion over it would sell
	// units a reorganisation may yet take back.
	if (view.held) refuse(HELD);
	if (view.issuances.length > 1) refuse(x.several);
	if (view.issuances.length !== 1 || !view.issuances[0].equals(assetId))
		refuse(x.another);
	return view;
};

const other = (role: OpeningRole): OpeningRole =>
	role === 'opener' ? 'acceptor' : 'opener';
/** `{ opener, acceptor }` from a value for the giver and one for the taker. */
const byRole = <T>(
	giver: OpeningRole,
	given: T,
	taken: T
): { opener: T; acceptor: T } =>
	giver === 'opener'
		? { opener: given, acceptor: taken }
		: { opener: taken, acceptor: given };

/**
 * The terms of the conversion `quote` prices, over the parent `facts`
 * give: one function, run by the taker's start, by both sides' verify and
 * by an app's estimate, so equal inputs give equal bytes. Pure: the
 * to-bitcoin ledger is read by the caller. Throws a refusal with its text,
 * in this order: the quote's room reads; the balances add up; to bitcoin,
 * the ledger is at the parent's state, the channel is not held, and it holds
 * exactly the quote's asset; to an asset there is something to trade; the
 * trade is within the quote's fill; to an asset, the giver keeps its reserve,
 * its output could pay the recovery of the units the taker's first payment
 * brings it, and the units of both sides fit an amount; to bitcoin the taker
 * can pay the fee.
 *
 * The giver is this side when the quote is `'local'` (this book issued
 * it) and the peer when it is `'peer'`. To an asset the taker pays its
 * whole balance less what it keeps, its units' carrier and the room for
 * its asset payments included, less the flat fee and less the fee of one way
 * back (`WAY_BACK_PART`), for the most units that buys, at the quote's rate,
 * and the giver funds the fee from its own coin. The fee of the way back is
 * kept only where the trade works with it: one that would leave the taker no
 * unit or the giver below its reserve is made without. The giver also brings
 * the quote's room (`conversionRoomOf`), units that stay its own and move no
 * sat, or none where the sale leaves it less than a side with units keeps. To
 * bitcoin the taker sells every unit it holds at the rate, less the fee, and
 * the giver brings on chain only what its balance cannot pay of the units'
 * worth and its own keep; its own units come home unpriced. Units worth less
 * than the fee, or none, leave the rest of it to the taker's bitcoin above
 * what the channel keeps.
 */
export function conversionTermsOf(
	ctx: Pick<
		IAssetConversionTermsContext,
		'channelId' | 'parent' | 'direction' | 'isOpener'
	>,
	facts: IAssetConversionParentFacts,
	quote: lightning.StoredQuote,
	ledger?: ConversionLedger
): IAssetConversionTerms {
	const x = CONVERSION_TERMS_TEXTS;
	const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
	const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
	const { feeratePerKw } = conversionMarkerOf(request);
	const assetId =
		request.transferType === rfq.TransferType.ReceivePayment
			? request.inAsset.assetId
			: request.outAsset.assetId;
	if (!assetId) return refuse(x.another);
	const asset = assetId.toString('hex');
	const rate = lightning.quoteAssetRate(request, accept);
	const fill = accept.maxInAsset ?? 0n;
	const offered = conversionRoomOf(request, accept);
	const mine: OpeningRole = ctx.isOpener ? 'opener' : 'acceptor';
	const g: OpeningRole = quote.origin === 'local' ? mine : other(mine);
	const t = other(g);
	const fee = conversionFeeSats(feeratePerKw);
	const parent = BigInt(facts.parentValueSats);
	const balance = {
		opener: BigInt(facts.balanceMsat.opener),
		acceptor: BigInt(facts.balanceMsat.acceptor)
	};
	const keep = (
		role: OpeningRole,
		capacity: bigint,
		assetCarrier = false
	): bigint =>
		conversionKeepMsat(role === 'opener', capacity, facts, assetCarrier);
	if (balance.opener + balance.acceptor !== 1000n * parent) refuse(x.balances);
	const toAsset = ctx.direction === 'to-asset';
	let contributions = { opener: 0n, acceptor: 0n };
	let issuance: bigint;
	let firstUnits: IAssetConversionTerms['firstCommitment']['units'];
	let after: { opener: bigint; acceptor: bigint };
	if (toAsset) {
		// What the taker's balance has above its keep and the fee. Its keep
		// holds the carrier of the units it buys and the room for its asset
		// payments; the giver keeps its plain reserve below, and the floor its
		// first payment needs.
		const left = balance[t] - keep(t, parent, true) - 1000n * fee;
		const F = facts.commitmentFeeratePerKw;
		/** The trade that buys the most units for `msat`. */
		const buying = (
			msat: bigint
		): { units: bigint; after: typeof after; short: boolean } => {
			const units = mostUnitsWithin(msat, rate);
			const paid = unitsWorthMsat(units, rate) + 1000n * fee;
			const then = byRole(g, balance[g] + paid, balance[t] - paid);
			// Once the taker's first payment settles the giver's output carries
			// units, and must pay their recovery. The worst moment for a
			// giver that opened the channel is the taker's next payment pending,
			// its fee priced with that HTLC; for one that accepted it, the first
			// settle. Each later payment only raises the output. The floor is the
			// revoked form's, as the keep's.
			const short =
				then[g] < keep(g, parent) ||
				then[g] +
					carrierMsat(largerDust(facts)) -
					(g === 'opener' ? 1000n * openerCostSats(F, 1) : 0n) <
					1000n * carrierFloorSats(F);
			return { units, after: then, short };
		};
		let trade = buying(tradedOf(left, 1000n * fee));
		if (trade.units < 1n || trade.short) trade = buying(left);
		const { units } = trade;
		if (units < 1n) refuse(x.nothing);
		if (units > fill) refuse(x.exceeds);
		if (trade.short) refuse(x.reserve);
		({ after } = trade);
		// Units of the giver's own need what the taker keeps for its units. On
		// a channel too small for both it brings none, at both sides alike.
		const room = after[g] < keep(g, parent, true) ? 0n : offered;
		issuance = units + room;
		if (issuance > MOST_UNITS) refuse(x.tooMany);
		const split = byRole(g, String(room), String(units));
		firstUnits = [
			{ assetId: asset, opener: split.opener, acceptor: split.acceptor }
		];
	} else {
		const view = conversionLedgerAt(ledger, ctx.parent.stateNumber, assetId);
		const held = view.fundings[0].balances.find((b) =>
			b.assetId.equals(assetId)
		);
		const local = held?.local ?? 0n;
		const peer = held?.peer ?? 0n;
		const taken = g === mine ? peer : local;
		const given = g === mine ? local : peer;
		const worth = taken > 0n ? unitsWorthMsat(taken, rate) : 0n;
		/** Below 0 where the taker's own bitcoin pays of the fee what the units do not. */
		const paid = worth - 1000n * fee;
		if (worth > fill) refuse(x.exceeds);
		// The least the giver brings so that it keeps its reserve at the
		// capacity its bringing makes, and when it opened the channel the
		// commitment fee with one HTLC, so the taker can pay it at once. What
		// a bringing of `sats` still needs grows with `sats`, by a hundredth
		// at most, so stepping up to it from 0 reaches the least that needs
		// no more in a few steps.
		const needs = (sats: bigint): bigint => {
			const missing = keep(g, parent + sats) - (balance[g] - paid);
			return missing > 0n ? (missing + 999n) / 1000n : 0n;
		};
		let bring = 0n;
		for (let need = needs(bring); need > bring; need = needs(bring))
			bring = need;
		contributions = byRole(g, bring, 0n);
		after = byRole(g, balance[g] - paid + 1000n * bring, balance[t] + paid);
		// A trade that brings the taker no sat leaves it what it keeps on a
		// bitcoin channel. One that does is the engine's to check, as before.
		const lacks = keep(t, parent + bring) - after[t];
		if (paid < 1000n && lacks > 0n)
			refuseFor(
				'fee-short',
				BeignetLightningErrorCode.ConversionRefused,
				x.feeShort,
				{
					side: t === mine ? 'local' : 'peer',
					satoshis: (lacks + 999n) / 1000n
				}
			);
		issuance = taken + given;
		firstUnits = undefined;
	}
	const budgets = byRole(g, String(fee), '0');
	return {
		version: 1,
		channelId: ctx.channelId,
		parent: {
			txid: ctx.parent.txid,
			outputIndex: ctx.parent.outputIndex,
			stateNumber: ctx.parent.stateNumber
		},
		direction: ctx.direction,
		targetType: facts.targetType,
		giver: g,
		candidate: {
			dustLimitSats: {
				opener: facts.dustLimitSats.opener,
				acceptor: facts.dustLimitSats.acceptor
			},
			maxAcceptedHtlcs: {
				opener: facts.maxAcceptedHtlcs.opener,
				acceptor: facts.maxAcceptedHtlcs.acceptor
			}
		},
		contributions: {
			opener: String(contributions.opener),
			acceptor: String(contributions.acceptor)
		},
		units: {
			holder: g,
			issuances: [{ assetId: asset, amount: String(issuance) }]
		},
		firstCommitment: {
			commitmentFeeratePerKw: facts.commitmentFeeratePerKw,
			balanceMsat: {
				opener: String(after.opener),
				acceptor: String(after.acceptor)
			},
			...(firstUnits ? { units: firstUnits } : {})
		},
		fees: {
			fundingPayer: g,
			budgets: { opener: budgets.opener, acceptor: budgets.acceptor },
			feeratePerKw,
			...(toAsset ? {} : { withdrawalPayer: g })
		},
		agreement: {
			reference: quote.id,
			expiresAt: Number(accept.expiry)
		},
		lockDepth: CONVERSION_LOCK_DEPTH
	};
}
