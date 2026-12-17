// Score every command of a compiled command tree against an utterance.
//
// The decoder walks the command token tree (trie) from its root. At each node, the model's next-token probabilities
// split the node's probability among its child tokens, the end of a phrase (the end token or final punctuation),
// and everything else. A command's probability is the sum over its phrases' ends; "none" is everything else (speech
// that leaves the tree) plus the small branches that are pruned. A command prior ("boost") then weighs commands
// against "none" - the model's language prior expects any sentence, but a listening page expects commands. The
// probabilities sum to one.


export class CommandChooser {
    // compiled - from build/compileCommands.mjs
    constructor(compiled) {
        this.commands = compiled.commands;
        const {tokens, parents, ends} = compiled.trie;
        this.tokens = tokens;
        this.ends = ends;
        this.endTokens = compiled.endTokens;
        this.commaToken = compiled.commaToken;
        this.alternatives = compiled.alternatives;
        this.children = tokens.map(() => []);
        for (let node = 1; node < tokens.length; node++) {
            this.children[parents[node]].push(node);
        }

        // The commands below each node (for the context)
        this.below = tokens.map(() => new Set());
        for (let node = tokens.length - 1; node >= 0; node--) {
            if (ends[node] >= 0) {
                this.below[node].add(ends[node]);
            }
            if (node > 0) {
                for (const command of this.below[node]) {
                    this.below[parents[node]].add(command);
                }
            }
        }
        this.setContext(null);
    }


    // Set the context - the top-level commands are active, plus the commands under the context command and its ancestors
    setContext(id) {
        const ancestors = new Set();
        for (let command = this.commands.find((item) => item.id === id); command; command = this.commands.find((item) => item.id === command.parent)) {
            ancestors.add(command.id);
        }
        this.context = id;
        this.active = this.commands.map((command) => command.parent === null || ancestors.has(command.parent));
        this.live = this.below.map((commands) => [...commands].some((ix) => this.active[ix]));
    }


    // The active commands
    activeCommands() {
        return this.commands.filter((_, ix) => this.active[ix]);
    }


    // Score the active commands against a finished transcription. Options:
    //   boost - how much more likely a command is than the model's general language prior assumes
    //   prune - branches less likely than this are not followed (their probability counts as "none")
    // Returns {choices: [{id, probability}], none, raw: {commands, none}, rows}
    choose(model, transcription, {boost = 20, prune = 0.002} = {}) {
        const cache = model.decoderCache();
        const mass = new Float64Array(this.commands.length);
        let none = 0;
        let rows = 0;
        let frontier = [{'node': 0, 'token': this.tokens[0], 'logMass': 0, 'parent': -1, 'comma': false}];
        while (frontier.length > 0) {
            const h = model.decoderForward(transcription, cache, frontier.map(({token, parent}) => ({token, parent})));
            const logprobs = model.logProbabilities(h, frontier.length);
            const firstRow = cache.count - frontier.length;
            rows += frontier.length;
            const next = [];
            for (const [row, {node, logMass, comma}] of frontier.entries()) {
                const base = row * model.vocabSize;
                const nodeMass = Math.exp(logMass);
                let covered = 0;

                // The end of a phrase
                const command = this.ends[node];
                if (command >= 0 && this.active[command]) {
                    let end = Math.exp(logprobs[base + model.endToken]);
                    for (const token of this.endTokens) {
                        end += Math.exp(logprobs[base + token]);
                    }
                    mass[command] += nodeMass * end;
                    covered += end;
                }

                // The phrases that continue - each child's token, its other-case forms, and an optional comma
                const follow = new Map();
                for (const child of this.children[node]) {
                    if (this.live[child]) {
                        follow.set(this.tokens[child], child);
                    }
                }
                for (const [token, child] of [...follow]) {
                    for (const other of this.alternatives[token] ?? []) {
                        if (!follow.has(other)) {
                            follow.set(other, child);
                        }
                    }
                }
                if (node > 0 && !comma && follow.size > 0 && !follow.has(this.commaToken)) {
                    follow.set(this.commaToken, node);
                }
                for (const [token, child] of follow) {
                    const logprob = logprobs[base + token];
                    covered += Math.exp(logprob);
                    if (Math.exp(logMass + logprob) >= prune) {
                        next.push({'node': child, token, 'logMass': logMass + logprob, 'parent': firstRow + row, 'comma': token === this.commaToken});
                    } else {
                        none += Math.exp(logMass + logprob);
                    }
                }
                none += nodeMass * Math.max(0, 1 - covered);
            }
            frontier = next;
        }

        // Apply the command prior
        const total = mass.reduce((sum, value, ix) => sum + (this.active[ix] ? value : 0), 0);
        const scale = 1 / (boost * total + none);
        const choices = this.commands
            .map((command, ix) => ({'id': command.id, 'probability': boost * mass[ix] * scale}))
            .filter((_, ix) => this.active[ix])
            .sort((first, second) => second.probability - first.probability);
        return {choices, 'none': none * scale, 'raw': {'commands': total, none}, rows};
    }
}
