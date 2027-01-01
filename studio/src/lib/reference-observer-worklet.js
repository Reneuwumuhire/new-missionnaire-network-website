// A silent 100 ms stereo tap for reference matching and the HQ MP3 encoder.

const FRAMES_PER_BLOCK = sampleRate / 10;

class ReferenceObserver extends AudioWorkletProcessor {
	constructor() {
		super();
		this.block = new Float32Array(FRAMES_PER_BLOCK * 2);
		this.offset = 0;
		this.port.onmessage = ({ data }) => {
			if (data !== 'finish' || !this.block) return;
			if (this.offset) this.port.postMessage(this.block.slice(0, this.offset));
			this.block = null;
			this.port.postMessage(null);
		};
	}

	process(inputs) {
		if (!this.block) return false;
		const input = inputs[0];
		const left = input?.[0];
		if (!left) return true;
		const right = input[1] ?? left;
		for (let frame = 0; frame < left.length; frame++) {
			this.block[this.offset++] = left[frame];
			this.block[this.offset++] = right[frame];
			if (this.offset === this.block.length) {
				this.port.postMessage(this.block, [this.block.buffer]);
				this.block = new Float32Array(FRAMES_PER_BLOCK * 2);
				this.offset = 0;
			}
		}
		return true;
	}
}

registerProcessor('reference-observer', ReferenceObserver);
