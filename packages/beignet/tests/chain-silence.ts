import { TapError, tapgarden } from 'doberge';

const { ChainNoAnswer } = tapgarden.TapgardenErrorCode;
/** What a chain says that got no answer, as `silence` has it. */
export const SILENCE = 'the chain server gave no answer';
/** The same behind its code. */
export const NO_ANSWER = `${ChainNoAnswer} ${SILENCE}`;

type Chain = Pick<tapgarden.ChainBridge, 'verifyHeader'>;
/**
 * Nobody can tell `chain` whether a block is real, until the function
 * returned is called. With `otherBlock` that is since its server has another
 * one at the height.
 */
export const silence = (
	chain: Chain,
	otherBlock?: 'other block'
): (() => void) => {
	const { verifyHeader } = chain;
	chain.verifyHeader = (): Promise<never> =>
		Promise.reject(
			new TapError(ChainNoAnswer, SILENCE, {
				details: { otherBlock: !!otherBlock }
			})
		);
	return (): void => {
		chain.verifyHeader = verifyHeader;
	};
};
/** The same while `run` runs. */
export const withoutAnswer = async <T>(
	chain: Chain,
	run: () => Promise<T>,
	otherBlock?: 'other block'
): Promise<T> => {
	const answers = silence(chain, otherBlock);
	try {
		return await run();
	} finally {
		answers();
	}
};
