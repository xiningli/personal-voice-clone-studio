"use client";

import katex from "katex";
import "katex/dist/katex.min.css";

// The statistics behind the leaderboard, written as the code computes them (lib/arena-stats.ts,
// lib/arena.ts, backend/metrics.py), not as the textbook versions: the BT fit has a pseudo-count
// prior and is mean-centred, the bootstrap resamples matches, and the quantiles are the code's.

export function Tex({ children, block = false }: { children: string; block?: boolean }) {
  const html = katex.renderToString(children, { displayMode: block, throwOnError: false, output: "html" });
  return block ? (
    <div className="overflow-x-auto py-1" dangerouslySetInnerHTML={{ __html: html }} />
  ) : (
    <span dangerouslySetInnerHTML={{ __html: html }} />
  );
}

function Section({ n, title, source, children }: { n: number; title: string; source: string; children: React.ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h4 className="text-sm font-semibold text-gray-900">
        {n}. {title}
        <code className="ml-2 text-[11px] font-normal text-gray-400">{source}</code>
      </h4>
      <div className="text-sm text-gray-700 space-y-1.5 leading-relaxed">{children}</div>
    </section>
  );
}

export default function ArenaMethods({ bootstrap = 1000 }: { bootstrap?: number }) {
  return (
    <details open className="rounded-lg border border-gray-200 bg-gray-50/60 px-4 py-3">
      <summary className="cursor-pointer select-none text-sm font-semibold text-gray-800">
        Methods &amp; formulas
      </summary>
      <div className="mt-3 space-y-5">
        <Section n={1} title="Bradley–Terry model" source="lib/arena-stats.ts · bradleyTerry">
          <p>
            Each instruction <Tex>{"i"}</Tex> has a latent strength <Tex>{"\\pi_i>0"}</Tex>, with log-strength{" "}
            <Tex>{"\\theta_i=\\ln\\pi_i"}</Tex>. The probability that a listener prefers <Tex>{"i"}</Tex> over{" "}
            <Tex>{"j"}</Tex> is
          </p>
          <Tex block>{"P(i \\succ j)=\\frac{\\pi_i}{\\pi_i+\\pi_j}=\\sigma(\\theta_i-\\theta_j)=\\frac{1}{1+e^{-(\\theta_i-\\theta_j)}}"}</Tex>
          <p>
            <b>Data.</b> A decided <code>test</code> vote whose winner is <Tex>{"w"}</Tex> yields one match{" "}
            <Tex>{"w \\succ \\ell"}</Tex> for every other candidate <Tex>{"\\ell"}</Tex> with a different instruction.{" "}
            <code>seed</code>, <code>repeat</code>, <code>anchor</code> and <code>duel</code> trials are excluded. Rounds
            from different backend models are never pooled, because <code>model</code> is a hard partition key. Write{" "}
            <Tex>{"W_i"}</Tex> for the wins of <Tex>{"i"}</Tex> and <Tex>{"n_{ij}"}</Tex> for the matches between{" "}
            <Tex>{"i"}</Tex> and <Tex>{"j"}</Tex>.
          </p>
        </Section>

        <Section n={2} title="Maximum-likelihood fit (MM / Zermelo iteration)" source="lib/arena-stats.ts · bradleyTerry">
          <p>
            The fit maximises the log-likelihood plus a Laplace prior. Every item gets <Tex>{"\\alpha=0.5"}</Tex> pseudo-win
            and <Tex>{"\\alpha"}</Tex> pseudo-loss against a virtual opponent of fixed strength 1, which keeps{" "}
            <Tex>{"\\hat\\pi_i"}</Tex> finite when an item has only wins or only losses.
          </p>
          <Tex block>{"\\ell(\\boldsymbol\\pi)=\\sum_{i}W_i\\ln\\pi_i-\\sum_{i<j}n_{ij}\\ln(\\pi_i+\\pi_j)\\;+\\;\\underbrace{\\alpha\\sum_i\\bigl[\\ln\\pi_i-2\\ln(\\pi_i+1)\\bigr]}_{\\text{prior}}"}</Tex>
          <p>The minorise–maximise update (Hunter, 2004) is</p>
          <Tex block>{"\\pi_i^{(t+1)}=\\frac{W_i+\\alpha}{\\dfrac{2\\alpha}{\\pi_i^{(t)}+1}+\\displaystyle\\sum_{j\\ne i}\\frac{n_{ij}}{\\pi_i^{(t)}+\\pi_j^{(t)}}},\\qquad \\pi^{(t+1)}\\leftarrow\\frac{\\pi^{(t+1)}}{\\bigl(\\prod_k\\pi_k^{(t+1)}\\bigr)^{1/n}}"}</Tex>
          <p>
            Iteration starts at <Tex>{"\\pi^{(0)}=\\mathbf 1"}</Tex> and stops when{" "}
            <Tex>{"\\max_i\\lvert\\Delta\\ln\\pi_i\\rvert<10^{-6}"}</Tex> or after 500 iterations. The <b>BT score</b> in
            the table is the mean-centred log-strength
          </p>
          <Tex block>{"\\hat\\theta_i=\\ln\\hat\\pi_i,\\qquad \\sum_i\\hat\\theta_i=0"}</Tex>
          <p>
            A score difference of <Tex>{"\\Delta"}</Tex> means a preference probability of <Tex>{"\\sigma(\\Delta)"}</Tex>.
            For example, <Tex>{"\\Delta=1 \\Rightarrow 73\\%"}</Tex>.
          </p>
        </Section>

        <Section n={3} title="Bootstrap 95% confidence interval" source="lib/arena-stats.ts · fitBradleyTerry">
          <p>
            Nonparametric bootstrap over the <Tex>{"M"}</Tex> matches. Each replicate <Tex>{"b=1,\\dots,B"}</Tex> draws{" "}
            <Tex>{"M"}</Tex> matches with replacement (seeded PRNG <code>mulberry32(20260915)</code>, so reruns are
            identical). It then refits the model with at most 200 iterations, giving <Tex>{"\\hat\\theta_i^{*(b)}"}</Tex>.
            Here <Tex>{`B=${bootstrap}`}</Tex>. The interval is the percentile interval of the sorted replicates:
          </p>
          <Tex block>{"\\mathrm{CI}_{95}(\\theta_i)=\\Bigl[\\hat\\theta^{*}_{i,(\\lfloor0.025B\\rfloor)},\\;\\hat\\theta^{*}_{i,(\\lfloor0.975B\\rfloor)}\\Bigr]"}</Tex>
          <p className="text-xs text-gray-500">
            The resampling unit is the match, not the vote. For a 2-candidate round the two are the same. A 3–4
            candidate round contributes 2–3 correlated matches, so its interval is slightly too narrow. A width above
            2 is flagged in the table as too few votes.
          </p>
        </Section>

        <Section n={4} title="Checkpoint duels: Wilson score interval" source="lib/arena-stats.ts · wilson, modelDuels">
          <p>
            Same line, instruction and seed, so the checkpoint is the only variable. Over the <Tex>{"n"}</Tex> decided
            duels, model A wins <Tex>{"k"}</Tex>, so <Tex>{"\\hat p=k/n"}</Tex>, and <Tex>{"z=1.96"}</Tex>:
          </p>
          <Tex block>{"\\mathrm{CI}_{95}(p)=\\frac{\\hat p+\\dfrac{z^2}{2n}\\;\\pm\\;z\\sqrt{\\dfrac{\\hat p(1-\\hat p)}{n}+\\dfrac{z^2}{4n^2}}}{1+\\dfrac{z^2}{n}}\\;\\cap\\;[0,1]"}</Tex>
          <p className="text-xs text-gray-500">Ties (no preference) are counted separately and left out of <Tex>{"n"}</Tex>.</p>
        </Section>

        <Section n={5} title="Elo (live view only)" source="lib/arena.ts · applyElo">
          <Tex block>{"E_a=\\frac{1}{1+10^{(R_b-R_a)/400}},\\qquad R_a\\leftarrow R_a+K\\,(S_a-E_a),\\quad K=32,\\;R^{(0)}=1000,\\;S_a\\in\\{1,\\tfrac12,0\\}"}</Tex>
          <p className="text-xs text-gray-500">
            Elo is order-dependent and includes every trial type. It is not used for ranking, which uses the BT
            estimate above.
          </p>
        </Section>

        <Section n={6} title="Word error rate (intelligibility)" source="backend/metrics.py · word_error_rate">
          <p>
            faster-whisper transcribes each candidate. Both the line and the transcript go through Whisper&apos;s{" "}
            <code>EnglishTextNormalizer</code> (contractions, numerals, spelling variants). Then the word-level
            Levenshtein distance against the reference of <Tex>{"N"}</Tex> words is
          </p>
          <Tex block>{"\\mathrm{WER}=\\frac{S+D+I}{N}=\\frac{d_{\\mathrm{lev}}(\\mathbf r,\\mathbf h)}{|\\mathbf r|},\\qquad \\mathrm{WER}=\\begin{cases}0 & |\\mathbf r|=|\\mathbf h|=0\\\\ 1 & |\\mathbf r|=0<|\\mathbf h|\\end{cases}"}</Tex>
          <p className="text-xs text-gray-500">
            <Tex>{"S,D,I"}</Tex> are substitutions, deletions and insertions. A hallucinated insertion can push WER above
            1.
          </p>
        </Section>

        <Section n={7} title="Speaker similarity (SECS, CAM++)" source="backend/metrics.py · speaker_similarity">
          <p>
            <Tex>{"\\mathbf e=f_{\\text{CAM++}}\\bigl(\\mathrm{fbank}_{80}(x_{16\\,\\mathrm{kHz}})-\\overline{\\mathrm{fbank}}\\bigr)"}</Tex>{" "}
            is the x-vector of an utterance. The features are 80-bin Kaldi fbank with per-utterance mean normalisation,
            extracted exactly as CosyVoice conditions on them. Similarity is the cosine between the candidate and the
            profile&apos;s reference prompt:
          </p>
          <Tex block>{"\\mathrm{SECS}(a,b)=\\frac{\\mathbf e_a^{\\top}\\mathbf e_b}{\\lVert\\mathbf e_a\\rVert\\,\\lVert\\mathbf e_b\\rVert+\\varepsilon},\\qquad \\varepsilon=10^{-12},\\quad \\mathrm{SECS}\\in[-1,1]"}</Tex>
        </Section>

        <Section n={8} title="Rater reliability" source="lib/arena-stats.ts · raterReliability">
          <Tex block>{"\\text{test–retest agreement}=\\frac{\\#\\{\\text{repeat trials with the same winning instruction}\\}}{\\#\\{\\text{repeat trials}\\}}"}</Tex>
          <Tex block>{"\\text{anchor accuracy}=\\frac{\\#\\{\\text{recording picked, or rated more similar than every synthesis}\\}}{\\#\\{\\text{anchor trials}\\}}"}</Tex>
          <p className="text-xs text-gray-500">
            A repeat re-serves an earlier pair with fresh blind labels. Two &ldquo;no preference&rdquo; answers count as
            agreement. An anchor pairs a real recording with synthesis, so a rater who is listening should pick the
            recording.
          </p>
        </Section>

        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          WER and SECS are computed and reported for every candidate and per model. They are <b>not</b> an automatic
          gate: checkpoint selection averages the best checkpoints by validation loss (<code>--val_best</code>), and
          the studio switches the served model by hand (the personal site loads the newest fine-tuned checkpoint). The WER rejection rule (WER &gt; 0.10 and ≥ 3 words differ)
          applies to recorded corpus takes in QC, not to checkpoints.
        </p>
      </div>
    </details>
  );
}
