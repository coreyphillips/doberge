import { Psbt } from 'bitcoinjs-lib';
import {
	keychain,
	lightning,
	proof,
	tapgarden,
	tappsbt,
	tapsend
} from 'doberge';
import type { IAssetOpenContext } from './lightning-engine';
import type { AssetLightningWallet } from './lightning-service';
import {
	bytes,
	derivation,
	hex,
	normalized,
	ownedScript,
	pack,
	point,
	reservation,
	role,
	save,
	stored,
	type DualFundingPolicy,
	type LocalPlan,
	type Proposal
} from './lightning-dual-funding-data';
import {
	madeTree,
	requireMadeFormat,
	versionOfTree
} from './lightning-dual-format';
import {
	coinsFor,
	freeCoins,
	historyLengths,
	type CoinChoice,
	type UnitCoin
} from './lightning-unit-coins';
import type { JointNetwork } from './network';

/**
 * The records of the coins that `wanted` is taken from, for the plan tagged
 * `owner`: each amount by `coinsFor`, less what a coin already taken for
 * another holds of it. With the same coins it is the same choice each time.
 */
export function selectAssets(
	records: tapgarden.OwnedAssetRecord[],
	wanted: readonly { assetId: Buffer; amount: bigint }[],
	group: Buffer | undefined,
	owner: string,
	choice?: CoinChoice
): tapgarden.OwnedAssetRecord[] {
	const assets = new Set(wanted.map((a) => hex(a.assetId)));
	if (!wanted.length || wanted.length > 3 || assets.size !== wanted.length)
		throw Error('Opening requires distinct asset allocations');
	const coins = freeCoins(records, assets, group && hex(group), owner, choice);
	const selected = new Set<string>();
	for (const w of wanted) {
		if (w.assetId.length !== 32 || w.amount <= 0n)
			throw Error('Invalid local asset allocation');
		let missing = w.amount;
		const others: UnitCoin[] = [];
		for (const { outpoint, history, units: held } of coins) {
			const units = held.get(hex(w.assetId)) ?? 0n;
			if (selected.has(outpoint)) missing -= units;
			else if (units) others.push({ outpoint, history, units });
		}
		if (missing <= 0n) continue;
		const picked = coinsFor(others, missing, choice?.fits);
		if (!picked) throw Error('Insufficient available assets for opening');
		for (const { outpoint } of picked) selected.add(outpoint);
	}
	return records.filter((r) => selected.has(r.anchorOutPoint));
}

export async function createProposal(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	network: JointNetwork,
	policy: DualFundingPolicy,
	ctx: IAssetOpenContext
): Promise<Buffer> {
	const id = hex(ctx.attempt),
		owner = reservation(id),
		side = role(ctx);
	const walletGeneration = ctx.walletGeneration;
	if (
		walletGeneration === 5 &&
		(!policy.assetSpliceRecovery || !policy.selectSplice)
	)
		throw Error('Revocable asset opening requires an enrolled wallet policy');
	return wallet.lock('wallet', async () => {
		if (stored(store, 'abandoned/' + id))
			throw Error('Dual opening was abandoned');
		const previous = stored<LocalPlan>(store, 'local/' + id);
		if (previous) {
			if (
				previous.walletGeneration !== walletGeneration ||
				previous.owner !== side ||
				previous.peer !== ctx.peer ||
				previous.channelId !== hex(ctx.channelId)
			)
				throw Error('Opening attempt changed');
			if (stored(store, 'auth/' + id) === undefined)
				requireMadeFormat(wallet, previous.proposal.version);
			return pack(previous.proposal);
		}
		const sats = (ctx.isInitiator ? ctx.open : ctx.accept).fundingSatoshis;
		const terms = await policy.selectContribution({
			role: side,
			peerPubkey: ctx.peer,
			attemptId: Buffer.from(ctx.attempt),
			bitcoinContributionSats: sats
		});
		if (
			terms.maximumFeeSats < 0n ||
			!wallet.anchor.signTransferInputs ||
			!wallet.stores.commitAssetTransition ||
			!wallet.chain.getTransaction ||
			!wallet.stores.assets.reserveAssets
		)
			throw Error(
				'Dual funding requires bounded fees, sparse signing and atomic stores'
			);
		const held = await wallet.stores.assets.listAssets();
		const records = selectAssets(held, terms.assets, terms.groupKey, owner, {
			history: await historyLengths(
				wallet.stores.proofs,
				held,
				terms.assets.map((a) => hex(a.assetId))
			)
		});
		const assets = terms.assets
			.map((w) => ({ id: hex(w.assetId), units: w.amount.toString() }))
			.sort((a, b) => a.id.localeCompare(b.id));
		const change = assets.some(
			(a) =>
				records
					.filter((r) => r.assetId === a.id)
					.reduce((n, r) => n + BigInt(r.amount), 0n) > BigInt(a.units)
		);
		const next = async (): Promise<tapgarden.KeyRecord> =>
			tapgarden.keyRecord(await wallet.keys.deriveNextKey(212));
		const joint = await next(),
			payout = await next(),
			changeScript = await next(),
			changeAnchor = await next();
		const proposal: Proposal = {
			version: versionOfTree(madeTree(wallet)),
			attempt: id,
			owner: side,
			jointKey: hex(ownedScript(joint).subarray(1)),
			payoutKey: hex(ownedScript(payout)),
			group: terms.groupKey && hex(terms.groupKey),
			assets,
			inputs: [],
			outputs: []
		};
		const template: tapsend.AnchorTemplate = {
			tx: { version: 2, lockTime: ctx.open.locktime, txIn: [], txOut: [] },
			inputs: [],
			outputs: []
		};
		const prior = new Map<
			string,
			{ tx: proof.MsgTx; assets: Proposal['inputs'][number]['assets'] }
		>();
		const offset = ctx.isInitiator ? 0 : 1;
		for (const r of records) {
			const history = await wallet.stores.proofs.getProofFile(
				r.assetId,
				r.scriptKey,
				r.anchorOutPoint
			);
			if (!history) throw Error('Missing funding asset history');
			const tip = proof.fileLastProof(proof.decodeFile(history));
			const input = tappsbt.fromProofs([tip], network.hrp, 1).inputs[0];
			if (
				point(input.prevId.outPoint) !== r.anchorOutPoint ||
				hex(input.prevId.scriptKey) !== r.scriptKey ||
				hex(input.prevId.id) !== r.assetId
			)
				throw Error('Asset inventory differs from its provenance');
			const challenge = await lightning.signFundingOwnershipProof(tip, {
				chainParamsHrp: network.hrp,
				signer: wallet.keys,
				scriptKeyDerivation: derivation(r)
			});
			const entry = prior.get(r.anchorOutPoint) ?? {
				tx: tip.anchorTx,
				assets: []
			};
			entry.assets.push({
				proof: bytes(proof.encodeProof(challenge)),
				history: bytes(history)
			});
			if (!prior.has(r.anchorOutPoint)) {
				const key = tapgarden.keyFromRecord(r.anchorKeyDescriptor!);
				const [bip, tr] = tappsbt.bip32DerivationFromKeyDesc(
					keychain.toPsbtKeyDescriptor(key),
					tappsbt.hdCoinType(network.hrp)
				);
				template.inputs.push({
					prevOut: input.prevId.outPoint,
					anchor: {
						...input.anchor,
						internalKey: key.pubKey,
						bip32Derivation: [bip],
						trBip32Derivation: [tr]
					}
				});
				template.tx.txIn.push({
					prevOut: input.prevId.outPoint,
					sequence: 0xfffffffd,
					signatureScript: Buffer.alloc(0),
					witness: []
				});
			}
			prior.set(r.anchorOutPoint, entry);
		}
		const addFixedOutput = (key: tapgarden.KeyRecord, value: bigint): void => {
			template.tx.txOut.push({
				value,
				pkScript: Buffer.concat([
					Buffer.from([0x51, 32]),
					ownedScript(key).subarray(1)
				])
			});
			template.outputs.push({
				internalKey: tapgarden.keyFromRecord(key).pubKey,
				bip32Derivation: [],
				trBip32Derivation: []
			});
		};
		addFixedOutput(joint, sats);
		if (change) addFixedOutput(changeAnchor, 1000n);
		if (!(await wallet.stores.assets.reserveAssets(owner, records, Date.now())))
			throw Error('Local asset reservation changed');
		try {
			await wallet.anchor.releaseFunding?.(owner);
			const funded = await wallet.anchor.fundTransfer(
				template,
				Math.ceil(ctx.open.fundingFeeratePerkw / 250),
				owner,
				{ maxFee: terms.maximumFeeSats, nativeWitnessOnly: true }
			);
			if (funded.fee === undefined || funded.fee > terms.maximumFeeSats)
				throw Error('Opening exceeds local funding fee budget');
			const psbt = Psbt.fromBase64(funded.psbt);
			for (const [i, input] of funded.template.tx.txIn.entries()) {
				const op = point(input.prevOut),
					known = prior.get(op);
				const tx =
					known?.tx ?? (await wallet.chain.getTransaction!(op.split(':')[0]));
				if (!proof.txid(tx).equals(input.prevOut.hash))
					throw Error('Bitcoin funding prevout mismatch');
				const k = psbt.data.inputs[i].tapInternalKey;
				proposal.inputs.push({
					prevTx: bytes(
						proof.encodeTx({
							...tx,
							txIn: tx.txIn.map((t) => ({ ...t, witness: [] }))
						})
					),
					vout: input.prevOut.index,
					serial: String(1000 + 2 * i + offset),
					assets: known?.assets ?? [],
					bip86: !known && k ? hex(normalized(k)) : undefined
				});
			}
			if (change)
				proposal.outputs.push({
					serial: String(2 + offset),
					sats: '1000',
					role: 'asset-change',
					key: hex(tapgarden.keyFromRecord(changeAnchor).pubKey),
					script: hex(ownedScript(changeScript))
				});
			for (const [i, output] of funded.template.tx.txOut.entries()) {
				if (i < template.tx.txOut.length) {
					const fixed = template.tx.txOut[i];
					if (
						fixed.value !== output.value ||
						!fixed.pkScript.equals(output.pkScript)
					)
						throw Error('Local fixed funding output changed');
					continue;
				}
				const k =
					funded.template.outputs[i]?.internalKey ??
					wallet.anchor
						.noAssetAllocations?.(funded.template.tx)
						.find((o) => o.outputIndex === i)?.internalKey;
				proposal.outputs.push({
					serial: String(4 + 2 * (i - template.tx.txOut.length) + offset),
					sats: String(output.value),
					role: 'bitcoin',
					script: hex(output.pkScript),
					key: k && hex(k)
				});
			}
			const local: LocalPlan = {
				...(walletGeneration && { walletGeneration }),
				peer: ctx.peer,
				owner: side,
				channelId: hex(ctx.channelId),
				proposal,
				psbt: funded.psbt,
				maxFee: String(terms.maximumFeeSats),
				selected: records,
				joint,
				payout,
				changeScript,
				changeAnchor
			};
			const raw = pack(proposal);
			save(store, 'local/' + id, local);
			return raw;
		} catch (e) {
			await wallet.anchor.releaseFunding?.(owner);
			await wallet.stores.assets.releaseAssets?.(owner);
			throw e;
		}
	});
}
