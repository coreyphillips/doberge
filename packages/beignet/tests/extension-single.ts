import type {
	AssetExtensionChannel,
	AssetExtensionClose,
	AssetExtensionLimit,
	AssetExtensionRow,
	AssetExtensionState,
	AssetExtensionSwitch,
	AssetExtensionUnit
} from '../src/extension';
import type { Booted } from './extension-harness';

/*
 * What `/state` says of a wallet that has to do with one asset, as one piece.
 * Most tests have no other, and ask for one number. Those of several assets,
 * and of the shape itself, read the rows.
 */

type Reason = AssetExtensionLimit['reason'];
type Named = Pick<AssetExtensionRow, 'assetId' | 'unit'>;
export interface Single {
	/** What its channel holds, or gets. */
	unit: AssetExtensionUnit | 'bitcoin' | null;
	channel: Pick<
		AssetExtensionChannel,
		'channelId' | 'state' | 'held' | 'closing'
	> | null;
	/** Of a channel that an asset has, or had. */
	assetBalance: {
		/** This side's. Of a channel that closes, what it had. */
		totalUnits: string | null;
		receivableUnits: string | null;
		sendablePayments: number | null;
		onChainUnits: string | null;
	} | null;
	sending: (Named & { units: string })[];
	arriving: ({ channelId: string; units: string | null } & {
		assetId: string | null;
		unit: AssetExtensionUnit | null;
		since: number | null;
		reason: Reason;
	})[];
	/** Null where the records do not read. */
	onChain:
		| (Named & { units: string | null } & NonNullable<
					AssetExtensionRow['onChain']
				>)[]
		| null;
	send: AssetExtensionLimit;
	receive: AssetExtensionLimit;
	/** How many more of its channels close. */
	othersClosing: number;
	conversion: AssetExtensionSwitch | null;
	close: AssetExtensionClose | null;
	now: number;
}

export const singleOf = ({
	assets,
	bitcoinChannels,
	unknown,
	now
}: AssetExtensionState): Single => {
	const all: { channel: AssetExtensionChannel; row?: AssetExtensionRow }[] = [
		...assets.flatMap((row) =>
			row.channels.map((channel) => ({ channel, row }))
		),
		...[...bitcoinChannels, ...unknown].map((channel) => ({ channel }))
	];
	const first = all.find(({ channel }) => !channel.closing) ?? all[0];
	const row = first?.row ?? assets[0];
	const nothing = { maxUnits: '0', reason: 'NO_CHANNEL' as const };
	const named = ({ assetId, unit }: AssetExtensionRow): Named => ({
		assetId,
		unit
	});
	return {
		unit:
			first?.row?.unit ??
			(bitcoinChannels.includes(first?.channel) ? 'bitcoin' : null),
		channel: first
			? {
					channelId: first.channel.channelId,
					state: first.channel.state,
					held: first.channel.held,
					closing: first.channel.closing
				}
			: null,
		assetBalance: first?.row
			? {
					totalUnits: first.channel.units,
					receivableUnits: first.channel.receivableUnits,
					sendablePayments: first.channel.sendablePayments,
					onChainUnits: first.row.balance.onChain
				}
			: null,
		sending: assets.flatMap((each) =>
			each.balance.sending === '0'
				? []
				: { ...named(each), units: each.balance.sending }
		),
		arriving: all.flatMap(({ channel: { channelId, arriving }, row: of }) =>
			arriving
				? {
						channelId,
						assetId: of?.assetId ?? null,
						unit: of?.unit ?? null,
						...arriving
					}
				: []
		),
		onChain: assets.some(({ balance }) => balance.onChain === null)
			? null
			: assets.flatMap((each) =>
					each.onChain
						? {
								...named(each),
								units: each.balance.onChain,
								...each.onChain
							}
						: []
				),
		send: row?.send ?? nothing,
		receive: row?.receive ?? nothing,
		othersClosing: all.filter((each) => each !== first && each.channel.closing)
			.length,
		conversion: first?.channel.switch ?? null,
		close: first?.channel.close ?? null,
		now
	};
};
export const single = async (booted: Pick<Booted, 'get'>): Promise<Single> =>
	singleOf(await booted.get<AssetExtensionState>('/state'));
