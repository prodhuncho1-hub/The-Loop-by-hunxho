/**
 * THE LOOP — app.js
 * -------------------------------------------------------
 * A single-file state machine that renders every screen of
 * the game into #app. No framework, no build step, no
 * network calls — everything needed to play lives in this
 * bundle plus words.js.
 *
 * Screens (S.screen):
 *   setup -> handoff -> reveal -> (repeat per player) -> discussion
 *   -> voteHandoff -> vote -> (repeat per voter) -> tieDefense?
 *   -> challengeHandoff -> challenge -> gameOver
 *
 * See README.md for how to extend the word bank or tweak rules.
 */

(() => {
  "use strict";

  /* ============================= Constants ============================= */

  const MIN_PLAYERS = 3;
  const MAX_PLAYERS = 12;
  const DISCUSSION_SECONDS = 180;
  const ANSWER_SECONDS = 30;
  const CUSTOM_CATEGORIES_KEY = "loop_custom_categories_v1";
  const LAST_SETUP_KEY = "loop_last_setup_v1";
  const SCOREBOARD_KEY = "loop_scoreboard_v1";

  const SENSITIVE_SCREENS = ["reveal", "vote", "challenge"];
  const COVER_FOR = { reveal: "handoff", vote: "voteHandoff", challenge: "challengeHandoff" };

  /* ============================= App state ============================== */

  /** @type {any} */
  let S = freshSetupState();

  function freshSetupState() {
    return {
      screen: "setup",
      playerCount: 6,
      names: defaultNames(6),
      mode: "manual", // 'manual' | 'random' | 'chaos'
      manualImposterCount: 1,
      category: null, // null = random category each game
      manageOpen: false,
      manageSelectedCategory: null,
      manageNewCategoryName: "",
      manageNewWords: "",

      // populated once the game starts
      players: [], // [{name, isImposter}]
      secretWord: "",
      categoryUsed: "",
      imposterCount: 0,

      revealIndex: 0,

      timerSeconds: ANSWER_SECONDS,
      timerRunning: false,
      timerId: null,
      currentQuestion: "",
      questionTarget: 0,
      questionRounds: 3,
      questionRound: 1,
      questionAsker: 0,
      usedQuestions: [],
      questionsExhausted: false,

      voterIndex: 0,
      votes: {}, // voterIdx -> targetIdx
      voteRound: 1,
      eligibleVoterOrder: [], // player indices who still vote, in order
      tiedIndices: [],

      eliminatedIndex: null,
      guesserIndex: null,
      outcome: null, // see endGame() for the set of outcome codes
      roundRewardsApplied: false,
    };
  }

  function defaultNames(n) {
    const arr = [];
    for (let i = 0; i < n; i++) arr.push("");
    return arr;
  }

  /* ============================ Word bank merge ========================== */

  function loadCustomCategories() {
    try {
      const raw = localStorage.getItem(CUSTOM_CATEGORIES_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function saveCustomCategories(data) {
    try {
      localStorage.setItem(CUSTOM_CATEGORIES_KEY, JSON.stringify(data));
    } catch (e) {
      /* storage unavailable — fail silently, game still works this session */
    }
  }

  function allCategories() {
    const custom = loadCustomCategories();
    const merged = {};
    CATEGORY_ORDER.forEach((c) => (merged[c] = WORD_BANK[c]));
    Object.keys(custom).forEach((c) => {
      merged[c] = (merged[c] || []).concat(custom[c]);
    });
    return merged;
  }

  function categoryNames() {
    const all = allCategories();
    return Object.keys(all).filter((c) => all[c] && all[c].length > 0);
  }

  /* ============================== Utilities ============================== */

  function randInt(minInclusive, maxInclusive) {
    return Math.floor(Math.random() * (maxInclusive - minInclusive + 1)) + minInclusive;
  }

  function shuffledIndices(n) {
    const arr = Array.from({ length: n }, (_, i) => i);
    for (let i = arr.length - 1; i > 0; i--) {
      const j = randInt(0, i);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function pick(arr) {
    return arr[randInt(0, arr.length - 1)];
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtClock(totalSeconds) {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  }

  function playerName(i) {
    return escapeHtml(S.players[i].name);
  }

  /* ============================ Setup actions ============================ */

  function setPlayerCount(n) {
    n = Math.max(MIN_PLAYERS, Math.min(MAX_PLAYERS, n));
    const oldNames = S.names;
    const newNames = defaultNames(n);
    for (let i = 0; i < Math.min(n, oldNames.length); i++) newNames[i] = oldNames[i];
    S.playerCount = n;
    S.names = newNames;
    if (S.mode === "manual" && S.manualImposterCount > n - 1) {
      S.manualImposterCount = Math.max(0, n - 1);
    }
    render();
  }

  function setMode(mode) {
    S.mode = mode;
    render();
  }

  function setManualImposterCount(n) {
    S.manualImposterCount = Math.max(0, Math.min(S.playerCount, n));
    render();
  }

  function setCategory(cat) {
    S.category = cat; // null for "Surprise Me"
    render();
  }

  function validateSetup() {
    const errors = [];
    const trimmed = S.names.map((n) => n.trim());
    if (trimmed.some((n) => n.length === 0)) {
      // not an error — we auto-fill blanks with "Player N" at game start
    }
    if (S.playerCount < MIN_PLAYERS) errors.push(`You need at least ${MIN_PLAYERS} players.`);
    return errors;
  }

  /* ========================== Starting the game =========================== */

  function computeImposterCount(mode, playerCount) {
    if (mode === "manual") {
      return S.manualImposterCount;
    }
    if (mode === "random") {
      const cap = Math.max(1, Math.floor(playerCount / 3));
      return randInt(1, cap);
    }
    // chaos: anywhere from zero imposters to every single player
    return randInt(0, playerCount);
  }

  function startGame() {
    const names = S.names.map((n, i) => (n.trim() ? n.trim() : `Player ${i + 1}`));
    const n = S.playerCount;
    const imposterCount = computeImposterCount(S.mode, n);

    const cats = categoryNames();
    const chosenCategory = S.category && cats.includes(S.category) ? S.category : pick(cats);
    const wordPool = allCategories()[chosenCategory];
    const secretWord = pick(wordPool);

    const imposterSet = new Set(shuffledIndices(n).slice(0, imposterCount));
    const players = names.map((name, i) => ({ name, isImposter: imposterSet.has(i) }));

    S.players = players;
    S.secretWord = secretWord;
    S.categoryUsed = chosenCategory;
    S.imposterCount = imposterCount;
    S.revealIndex = 0;
    S.timerSeconds = ANSWER_SECONDS;
    S.timerRunning = false;
    S.currentQuestion = "";
    S.questionTarget = n > 1 ? 1 : 0;
    S.questionRound = 1;
    S.questionAsker = 0;
    S.usedQuestions = [];
    S.questionsExhausted = false;
    S.voterIndex = 0;
    S.votes = {};
    S.voteRound = 1;
    S.eligibleVoterOrder = shuffledIndices(n);
    S.tiedIndices = [];
    S.eliminatedIndex = null;
    S.guesserIndex = null;
    S.outcome = null;

    persistLastSetup();
    S.screen = "handoff";
    render();
  }

  function persistLastSetup() {
    try {
      localStorage.setItem(
        LAST_SETUP_KEY,
        JSON.stringify({ playerCount: S.playerCount, names: S.names, mode: S.mode, manualImposterCount: S.manualImposterCount, category: S.category, questionRounds: S.questionRounds })
      );
    } catch (e) {}
  }

  function restoreLastSetup() {
    try {
      const raw = localStorage.getItem(LAST_SETUP_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && saved.playerCount) {
        S.playerCount = saved.playerCount;
        S.names = saved.names && saved.names.length === saved.playerCount ? saved.names : defaultNames(saved.playerCount);
        S.mode = saved.mode || "manual";
        S.manualImposterCount = typeof saved.manualImposterCount === "number" ? saved.manualImposterCount : 1;
        S.category = saved.category || null;
        S.questionRounds = Math.max(1, Math.min(10, Number(saved.questionRounds) || 3));
      }
    } catch (e) {}
  }

  /* ========================= Role reveal sequence ========================= */

  function advanceReveal() {
    if (S.revealIndex < S.players.length - 1) {
      S.revealIndex += 1;
      S.screen = "handoff";
    } else {
      // Every mode, including Chaos, gets the same discussion and question rounds.
      beginQuestions();
      return;
    }
    render();
  }

  /* ======================= Questions and discussion ====================== */

  function beginQuestions() {
    S.screen = "questions";
    S.timerSeconds = ANSWER_SECONDS;
    S.timerRunning = false;
    S.currentQuestion = "";
    S.usedQuestions = [];
    S.questionsExhausted = false;
    S.questionRound = 1;
    S.questionAsker = 0;
    S.questionTarget = S.players.length > 1 ? 1 : 0;
    render();
  }

  function beginDiscussion() {
    clearInterval(S.timerId);
    S.screen = "discussion";
    S.timerSeconds = DISCUSSION_SECONDS;
    S.timerRunning = true;
    render();
    startTimerTick();
  }

  function startTimerTick() {
    clearInterval(S.timerId);
    S.timerId = setInterval(() => {
      if (!S.timerRunning) return;
      S.timerSeconds -= 1;
      if (S.timerSeconds <= 0) {
        S.timerSeconds = 0;
        S.timerRunning = false;
        clearInterval(S.timerId);
        updateTimerDom();
        if (S.screen === "questions" && S.currentQuestion) completeQuestionTurn();
        else if (S.screen === "discussion") goToVoting();
        return;
      }
      updateTimerDom();
    }, 1000);
  }

  function updateTimerDom() {
    const digits = document.getElementById("timer-digits");
    const ring = document.getElementById("timer-ring-fg");
    if (!digits || !ring) return;
    digits.textContent = fmtClock(S.timerSeconds);
    const duration = S.screen === "questions" ? ANSWER_SECONDS : DISCUSSION_SECONDS;
    const pct = S.timerSeconds / duration;
    const circumference = 2 * Math.PI * 100;
    ring.style.strokeDashoffset = String(circumference * (1 - pct));
    ring.classList.toggle("low", S.timerSeconds <= 10);
  }

  function toggleTimerPause() {
    S.timerRunning = !S.timerRunning;
    if (S.timerRunning) startTimerTick();
    render();
  }

  const QUESTION_BANK = {
    "Movies": [
      "Would you rather watch this at home or in a cinema? Why?",
      "What kind of person would enjoy this most?",
      "Would this be better as a comedy, drama, or action story?",
      "What is the first thing that comes to mind when you think of this?",
      "Would you recommend this to a child? Explain your answer.",
      "What would make this more interesting?",
      "Would you watch or experience this more than once? Why?",
      "What kind of soundtrack would suit this best?",
      "Would this work better as a short film or a long film?",
      "What emotion should this make the audience feel?",
      "What type of setting would fit this best?",
      "Would you rather watch this alone or with friends?",
      "What would make someone lose interest in this?",
      "Would this be better with a famous cast or unknown actors?",
      "What kind of ending would suit this best?",
      "Would you watch this if nobody you knew recommended it?",
      "What would you expect to see in the opening scene?",
      "Would this make a good series as well as a film?",
      "What age group would probably enjoy this most?",
      "Would you prefer this with subtitles or dubbed audio?",
      "What kind of character would be important in this?",
      "Would special effects improve this or make it worse?",
      "What would make this memorable years later?",
      "Would you watch this on a big screen? Why?",
      "What kind of real-world location could suit this story?",
      "Would you tell someone the ending before they watched it?",
      "What would be the biggest challenge in making this?",
      "Would this be more enjoyable with a plot twist?",
      "What would you change to make this more modern?",
      "Would a remake be a good idea? Why or why not?",
      "What kind of poster would make people want to watch this?",
      "Would this suit a family movie night?",
      "What would you expect the main conflict to be?",
      "Would this be more interesting from another character's point of view?",
      "What would make the trailer exciting?",
      "Would you choose this over a book with a similar story?",
      "What kind of director would be a good fit for this?",
      "Would this be better in the past, present, or future?",
      "What is one question you would ask the person who created this?",
      "If this had a sequel, what should it focus on?"
    ],
    "Celebrities": [
      "What do you think makes someone in this category memorable?",
      "Would you rather meet someone like this or watch them perform?",
      "What talent or quality would make this person stand out?",
      "What kind of place would you expect to see someone like this?",
      "What question would you ask a famous person like this?",
      "Do you think someone like this has more influence online or in real life?",
      "What might a typical working day look like for this person?",
      "Would you follow someone like this on social media? Why?",
      "What skill would be most important in this person's career?",
      "Would you rather hear this person speak or see them perform?",
      "What could make this person inspiring to others?",
      "What kind of audience would appreciate this person most?",
      "Would this person be recognised in many countries?",
      "What would be a suitable award for someone like this?",
      "What kind of project would you like to see this person try?",
      "Would you rather work with this person or interview them?",
      "What might people misunderstand about someone like this?",
      "What would make this person successful beyond being famous?",
      "Would this person be more recognised for talent or personality?",
      "What topic might this person know a lot about?",
      "What could make a conversation with this person interesting?",
      "Would this person be suited to hosting a television show?",
      "What kind of charity or cause might this person support?",
      "Would you trust this person's recommendations? Explain.",
      "What might this person have to practise every day?",
      "Would this person be more comfortable on stage or behind the scenes?",
      "What could make this person's career difficult?",
      "What kind of collaboration would surprise people?",
      "Would this person be recognised by their voice alone?",
      "What would you ask this person about their childhood?",
      "What quality would help this person handle criticism?",
      "Would this person be a good role model? Why or why not?",
      "What might this person do to relax after work?",
      "Would you rather see this person in a documentary or an interview?",
      "What could this person teach someone who wants a similar career?",
      "What kind of clothing or style might people associate with this person?",
      "Would this person be more interesting in a team or solo project?",
      "What achievement might make this person proudest?",
      "What would make this person stand out in a crowd?",
      "If this person changed careers, what could they try next?"
    ],
    "Animals": [
      "Would you want this as a pet? Why or why not?",
      "Where in the world would you expect to find this?",
      "What feature would help it survive?",
      "Would you rather observe it in the wild or in a zoo?",
      "What other animal do you think it has something in common with?",
      "Would you be comfortable being near one? Explain.",
      "What might this animal eat in its natural habitat?",
      "Would it be easier to spot during the day or at night?",
      "What kind of climate might suit it best?",
      "How might it protect itself from danger?",
      "Would it be more likely to live alone or in a group?",
      "What sound might it make to communicate?",
      "What part of its environment would it depend on most?",
      "Would it be more at home on land, in water, or in the air?",
      "What could threaten its habitat?",
      "How might it care for its young?",
      "Would it be easy to recognise from its tracks?",
      "What adaptation might make it unusual?",
      "Would it be more active in warm or cold weather?",
      "What role might it play in its ecosystem?",
      "How could people help protect this animal?",
      "Would it be difficult to study in the wild? Why?",
      "What other animal might compete with it for food?",
      "Could it camouflage itself in its surroundings?",
      "What might its daily routine look like?",
      "Would it travel long distances or stay in one area?",
      "What would surprise someone seeing it for the first time?",
      "How might it find food when resources are scarce?",
      "Would it be more vulnerable on land or in water?",
      "What natural ability would you want to borrow from it?",
      "What kind of shelter might it use?",
      "How might the seasons affect its behaviour?",
      "Would it be easy to mistake it for another animal?",
      "What would a wildlife photographer need to know before observing it?",
      "How might it communicate with others of its kind?",
      "What could happen if its population became too large?",
      "Would it adapt well to living near people?",
      "What is one myth or misconception people might have about it?",
      "How could changes in the environment affect it?",
      "What makes this animal important to nature?"
    ],
    "Food": [
      "Would you eat this for breakfast, lunch, or supper?",
      "What drink would go well with this?",
      "Would you rather make this at home or buy it?",
      "What ingredient or topping would improve it?",
      "Would you share this with friends or keep it to yourself?",
      "What occasion would be perfect for eating this?",
      "Would this work better as a snack or a full meal?",
      "What side dish would pair well with this?",
      "Would you prefer this sweet, savoury, or spicy?",
      "What smell might tell you this is ready to eat?",
      "Would you try a version made in another country?",
      "What kitchen tool might be useful for preparing this?",
      "Would this be easy to prepare for a large group?",
      "What could you serve before or after this?",
      "Would you rather eat this fresh or reheated?",
      "What could make this a healthier option?",
      "Would you choose this from a restaurant menu?",
      "What ingredient could someone use as a substitute?",
      "Would this be suitable for a picnic?",
      "What texture would you expect from this?",
      "Would you prefer a homemade or restaurant version?",
      "What country or region might be known for this?",
      "Could this be made into a vegetarian version?",
      "What would be the most important step in preparing it?",
      "Would this taste better in winter or summer?",
      "What could you add to make it more filling?",
      "Would you serve this at a celebration?",
      "What food would you never pair with this?",
      "Would this be easy to eat while travelling?",
      "What could make this dish look more appealing?",
      "Would you rather order this for delivery or eat it at a restaurant?",
      "What cooking method might work best for this?",
      "Could leftovers be used in another meal?",
      "What would you check on a menu before ordering this?",
      "Would you recommend this to someone trying a new cuisine?",
      "What flavour would balance this dish well?",
      "Would this be better served hot, cold, or at room temperature?",
      "What would make a homemade version different from a shop-bought one?",
      "Could this be served as part of a buffet?",
      "What memory or occasion might make someone enjoy this food?"
    ]
  };

  function generateDiscussionQuestion() {
    const bank = QUESTION_BANK[S.categoryUsed] || [
      "What is the first thing that comes to mind when you hear this category?",
      "Where would you most likely encounter something like this?",
      "What is one interesting fact or detail about something in this category?",
      "Would you choose this over an alternative? Why?",
      "Describe it without saying its name."
    ];
    const available = bank.filter((q) => !S.usedQuestions.includes(q));
    if (!available.length) {
      S.questionsExhausted = true;
      S.currentQuestion = "";
      render();
      return;
    }
    S.currentQuestion = pick(available);
    S.usedQuestions.push(S.currentQuestion);
    S.questionTarget = (S.questionAsker + 1) % S.players.length;
    S.timerSeconds = ANSWER_SECONDS;
    S.timerRunning = true;
    render();
    startTimerTick();
  }

  function completeQuestionTurn() {
    if (!S.currentQuestion) return;
    clearInterval(S.timerId);
    S.timerRunning = false;
    if (S.questionAsker < S.players.length - 1) {
      S.questionAsker += 1;
      S.currentQuestion = "";
      S.questionTarget = (S.questionAsker + 1) % S.players.length;
    } else if (S.questionRound < S.questionRounds) {
      S.questionRound += 1;
      S.questionAsker = 0;
      S.currentQuestion = "";
      S.questionTarget = 1;
    } else {
      // Chaos can produce rounds with no imposters or with everyone an imposter.
      // Let the full question sequence play before showing that special result.
      if (S.mode === "chaos" && S.imposterCount === 0) {
        endGame("coop_no_imposters");
      } else {
        beginDiscussion();
      }
      return;
    }
    render();
  }

  /* ================================ Voting ================================ */

  function goToVoting() {
    clearInterval(S.timerId);
    S.voterIndex = 0;
    S.votes = {};
    S.screen = "voteHandoff";
    render();
  }

  function advanceToVoteScreen() {
    S.screen = "vote";
    render();
  }

  function castVote(targetIndex) {
    const voter = S.eligibleVoterOrder[S.voterIndex];
    S.votes[voter] = targetIndex;
    if (S.voterIndex < S.eligibleVoterOrder.length - 1) {
      S.voterIndex += 1;
      S.screen = "voteHandoff";
      render();
    } else {
      tallyVotes();
    }
  }

  function tallyVotes() {
    const counts = new Array(S.players.length).fill(0);
    Object.values(S.votes).forEach((target) => (counts[target] += 1));
    const maxCount = Math.max(...counts);
    const top = counts.map((c, i) => (c === maxCount ? i : -1)).filter((i) => i !== -1);

    S.lastTallyCounts = counts;

    if (top.length === 1) {
      S.eliminatedIndex = top[0];
      S.screen = "voteResults";
      render();
    } else if (S.voteRound === 1) {
      S.tiedIndices = top;
      S.screen = "tieDefense";
      render();
    } else {
      // Second round tied again — fallback rule: no one is eliminated,
      // and the imposter(s) win by remaining undetected.
      S.tiedIndices = top;
      chooseImposterForFinalGuess();
    }
  }

  function startRevote() {
    S.voteRound += 1;
    S.voterIndex = 0;
    S.votes = {};
    S.eligibleVoterOrder = shuffledIndices(S.players.length);
    S.screen = "voteHandoff";
    render();
  }

  function chooseImposterForFinalGuess() {
    const imposters = S.players
      .map((player, index) => player.isImposter ? index : -1)
      .filter((index) => index !== -1);

    if (!imposters.length) {
      endGame("coop_no_imposters");
      return false;
    }

    // If the group caught an imposter, that player gets the final guess.
    // Otherwise, one of the hidden imposters is selected at random.
    S.guesserIndex = S.eliminatedIndex !== null && S.players[S.eliminatedIndex]?.isImposter
      ? S.eliminatedIndex
      : pick(imposters);
    S.screen = "challengeHandoff";
    render();
    return true;
  }

  function proceedFromVoteResults() {
    chooseImposterForFinalGuess();
  }

  /* ========================= Imposter final guess ========================= */

  function advanceToChallengeScreen() {
    S.screen = "challenge";
    render();
    setTimeout(() => {
      const el = document.getElementById("guess-input");
      if (el) el.focus();
    }, 50);
  }

  function submitGuess(rawGuess) {
    const guess = (rawGuess || "").trim().toLocaleLowerCase();
    const answer = S.secretWord.trim().toLocaleLowerCase();
    const correct = guess.length > 0 && guess === answer;
    endGame(correct ? "imposter_win_correct_guess" : "normal_win_wrong_guess");
  }

  /* ============================ Persistent scores ========================== */

  function loadScoreData() {
    try {
      const saved = JSON.parse(localStorage.getItem(SCOREBOARD_KEY) || "null");
      if (saved && typeof saved === "object") {
        return {
          rewardCount: Math.max(0, Number(saved.rewardCount) || 0),
          scores: saved.scores && typeof saved.scores === "object" ? saved.scores : {},
        };
      }
    } catch (e) {}
    return { rewardCount: 0, scores: {} };
  }

  function saveScoreData(data) {
    try {
      localStorage.setItem(SCOREBOARD_KEY, JSON.stringify(data));
    } catch (e) {
      /* Scores remain available for the current session if storage is unavailable. */
    }
  }

  function scoreKey(name) {
    return String(name || "").trim().toLocaleLowerCase();
  }

  function awardPoints(playerIndex) {
    const player = S.players[playerIndex];
    if (!player) return;
    const data = loadScoreData();
    const key = scoreKey(player.name);
    if (!key) return;
    const award = (data.rewardCount + 1) * 10;
    const existing = data.scores[key] || { name: player.name, points: 0 };
    existing.name = player.name;
    existing.points = (Number(existing.points) || 0) + award;
    data.scores[key] = existing;
    data.rewardCount += 1;
    saveScoreData(data);
  }

  function applyRoundRewards(outcome) {
    if (S.roundRewardsApplied) return;
    S.roundRewardsApplied = true;

    // Every player who voted for an actual imposter earns a reward.
    Object.entries(S.votes).forEach(([voterIndex, targetIndex]) => {
      const target = S.players[Number(targetIndex)];
      if (target && target.isImposter) awardPoints(Number(voterIndex));
    });

    // Imposters earn points individually only when nobody identifies one.
    if (outcome === "imposter_win_correct_guess" && S.guesserIndex !== null) {
      awardPoints(S.guesserIndex);
    }

    if (outcome === "imposter_win_wrong_vote" || outcome === "inconclusive_vote") {
      S.players.forEach((player, index) => {
        if (player.isImposter) awardPoints(index);
      });
    }
  }

  function getLeaderboard() {
    const data = loadScoreData();
    return Object.values(data.scores).sort((a, b) =>
      (Number(b.points) || 0) - (Number(a.points) || 0) ||
      String(a.name).localeCompare(String(b.name))
    );
  }

  function resetScores() {
    saveScoreData({ rewardCount: 0, scores: {} });
    resetToSetup();
  }

  /* ================================ Game over ============================= */

  function endGame(outcome) {
    applyRoundRewards(outcome);
    S.outcome = outcome;
    S.screen = "gameOver";
    render();
  }

  function playAgainSamePlayers() {
    const keep = { playerCount: S.playerCount, names: S.names, mode: S.mode, manualImposterCount: S.manualImposterCount, category: S.category, questionRounds: S.questionRounds };
    S = freshSetupState();
    S.playerCount = keep.playerCount;
    S.names = keep.names;
    S.mode = keep.mode;
    S.manualImposterCount = keep.manualImposterCount;
    S.category = keep.category;
    S.questionRounds = keep.questionRounds;
    S.screen = "setup";
    render();
  }

  function resetToSetup() {
    const keep = { playerCount: S.playerCount, names: S.names, mode: S.mode, manualImposterCount: S.manualImposterCount, category: S.category, questionRounds: S.questionRounds };
    S = freshSetupState();
    Object.assign(S, keep);
    render();
  }

  /* ============================================================
     RENDERING
     ============================================================ */

  function render() {
    const app = document.getElementById("app");
    app.innerHTML = renderScreen();
    afterRender();
  }

  function renderScreen() {
    switch (S.screen) {
      case "setup":
        return S.manageOpen ? renderManageCategories() : renderSetup();
      case "handoff":
        return renderHandoff();
      case "reveal":
        return renderReveal();
      case "questions":
        return renderQuestions();
      case "discussion":
        return renderDiscussion();
      case "voteHandoff":
        return renderVoteHandoff();
      case "vote":
        return renderVote();
      case "voteResults":
        return renderVoteResults();
      case "tieDefense":
        return renderTieDefense();
      case "challengeHandoff":
        return renderChallengeHandoff();
      case "challenge":
        return renderChallenge();
      case "gameOver":
        return renderGameOver();
      default:
        return `<div class="screen">Unknown screen.</div>`;
    }
  }

  function brandMark() {
    return `<div class="brand"><span class="brand-mark">THE LOOP</span></div>`;
  }

  /* ---------------------------- Setup screen ---------------------------- */

  function renderSetup() {
    const cats = categoryNames();
    return `
    <div class="screen screen-setup">
      ${brandMark()}
      <div class="screen-title" style="margin-top:18px;">New round</div>
      <p class="screen-subtitle">One phone, one secret word, one or more imposters hiding in plain sight.</p>

      <div class="card">
        <div class="field-label">Players</div>
        <div class="stepper">
          <button class="stepper-btn" data-action="player-count-dec">−</button>
          <div class="stepper-value">${S.playerCount}</div>
          <button class="stepper-btn" data-action="player-count-inc">+</button>
        </div>
        <div class="stepper-caption">${MIN_PLAYERS}–${MAX_PLAYERS} players, passing one phone around</div>
      </div>

      <div class="card">
        <div class="field-label">Question rounds</div>
        <div class="stepper">
          <button class="stepper-btn" data-action="question-rounds-dec">−</button>
          <div class="stepper-value">${S.questionRounds}</div>
          <button class="stepper-btn" data-action="question-rounds-inc">+</button>
        </div>
        <div class="stepper-caption">Each player asks the next player once per round · ${S.playerCount * S.questionRounds} questions total</div>
      </div>

      <div class="card">
        <div class="field-label">Names</div>
        <div class="name-list">
          ${S.names
            .map(
              (name, i) => `
            <div class="name-row">
              <span class="seat-no">${i + 1}</span>
              <input type="text" data-name-index="${i}" maxlength="18"
                     placeholder="Player ${i + 1}" value="${escapeHtml(name)}" autocomplete="off">
            </div>`
            )
            .join("")}
        </div>
      </div>

      <div class="card">
        <div class="field-label">Imposter mode</div>
        <div class="segmented">
          <button class="${S.mode === "manual" ? "active" : ""}" data-action="set-mode" data-mode="manual">Manual</button>
          <button class="${S.mode === "random" ? "active" : ""}" data-action="set-mode" data-mode="random">Random</button>
          <button class="${S.mode === "chaos" ? "active" : ""}" data-action="set-mode" data-mode="chaos">Chaos</button>
        </div>
        ${renderModeDesc()}
      </div>

      <div class="card">
        <div class="field-label">Category</div>
        <div class="category-grid">
          ${cats
            .map(
              (c) => `<button class="category-chip ${S.category === c ? "active" : ""}" data-action="set-category" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`
            )
            .join("")}
          <button class="category-chip wide ${S.category === null ? "active" : ""}" data-action="set-category" data-cat="">🎲 Surprise me (random category)</button>
        </div>
      </div>

      <button class="text-link" data-action="open-manage" style="margin: 0 auto;">+ Add words &amp; categories</button>

      <div class="btn-stack">
        <button class="btn btn-amber" data-action="start-game">Reveal roles</button>
      </div>
    </div>`;
  }

  function renderModeDesc() {
    if (S.mode === "manual") {
      return `
        <div class="mode-desc">You choose exactly how many imposters are in the round.</div>
        <div class="stepper" style="margin-top:12px;">
          <button class="stepper-btn" data-action="imposter-count-dec">−</button>
          <div class="stepper-value">${S.manualImposterCount}</div>
          <button class="stepper-btn" data-action="imposter-count-inc">+</button>
        </div>
        <div class="stepper-caption">${S.manualImposterCount === 0 ? "No imposters — a cooperative round" : S.manualImposterCount === S.playerCount ? "Every player is an imposter" : "imposter" + (S.manualImposterCount === 1 ? "" : "s")}</div>`;
    }
    if (S.mode === "random") {
      return `<div class="mode-desc">The game secretly rolls the number of imposters for you. Could be one, could be more.</div>`;
    }
    return `<div class="mode-desc">Total chaos: there might be zero imposters, one, several, or every single player. Nobody is told the count — not even you.</div>`;
  }

  /* ---------------------------- Manage categories ------------------------ */

  function renderManageCategories() {
    const all = allCategories();
    const custom = loadCustomCategories();
    const names = Object.keys(all);
    const selected = S.manageSelectedCategory && names.includes(S.manageSelectedCategory) ? S.manageSelectedCategory : names[0];

    return `
    <div class="screen">
      <div class="top-bar">
        <button class="icon-btn" data-action="close-manage">‹</button>
        <div class="screen-title" style="font-size:1.2rem;">Words &amp; categories</div>
        <span style="width:38px;"></span>
      </div>

      <div class="card scroll-area" style="max-height: 38vh;">
        ${names
          .map(
            (n) => `
          <div class="manage-cat-row">
            <div>
              <div class="manage-cat-name">${escapeHtml(n)}</div>
              <div class="manage-cat-count">${all[n].length} words${custom[n] ? " · custom" : ""}</div>
            </div>
            <button class="btn btn-outline btn-sm" data-action="manage-select" data-cat="${escapeHtml(n)}">${selected === n ? "Selected" : "Select"}</button>
          </div>`
          )
          .join("")}
      </div>

      <div class="card">
        <div class="field-label">Add words to “${escapeHtml(selected || "")}”</div>
        <textarea class="guess-input" id="manage-words-input" placeholder="Comma or newline separated, e.g. Lion, Zebra, Shark">${escapeHtml(S.manageNewWords)}</textarea>
        <div class="btn-row" style="margin-top:12px;">
          <button class="btn btn-amber" data-action="manage-add-words" data-cat="${escapeHtml(selected || "")}">Add words</button>
        </div>
      </div>

      <div class="card">
        <div class="field-label">Create a new category</div>
        <input class="text-input" id="manage-new-cat-name" type="text" maxlength="24" placeholder="Category name" value="${escapeHtml(S.manageNewCategoryName)}">
        <textarea class="guess-input" id="manage-new-cat-words" placeholder="Starting words, comma or newline separated"></textarea>
        <div class="btn-row" style="margin-top:12px;">
          <button class="btn btn-outline" data-action="manage-create-category">Create category</button>
        </div>
      </div>

      <div class="btn-stack">
        <button class="btn btn-amber" data-action="close-manage">Done</button>
      </div>
    </div>`;
  }

  /* ---------------------------- Handoff screens --------------------------- */

  function renderProgressDots(current, total) {
    let dots = "";
    for (let i = 0; i < total; i++) {
      const cls = i < current ? "done" : i === current ? "current" : "";
      dots += `<span class="${cls}"></span>`;
    }
    return `<div class="progress-dots">${dots}</div>`;
  }

  function renderHandoff() {
    const i = S.revealIndex;
    const name = playerName(i);
    return `
    <div class="screen">
      <div class="handoff-screen">
        <div class="eye-mark"></div>
        <div class="handoff-kicker">Pass the phone to</div>
        <div class="handoff-name">${name}</div>
        <p class="handoff-instructions">Make sure no one else can see the screen. Only ${name} should look.</p>
        ${renderProgressDots(i, S.players.length)}
        <div style="width:100%; margin-top: 10px;">
          <button class="btn btn-amber" data-action="reveal-show">I'm ${name} — show my role</button>
        </div>
      </div>
    </div>`;
  }

  function renderReveal() {
    const i = S.revealIndex;
    const p = S.players[i];
    const isLast = i === S.players.length - 1;
    return `
    <div class="screen">
      <div class="reveal-screen">
        ${
          p.isImposter
            ? `<div class="stamp stamp-imposter">
                 <div class="stamp-label">Your role</div>
                 <div class="stamp-value">YOU ARE THE IMPOSTER</div>
                 <div class="stamp-category">You don't get a word. Blend in and bluff.</div>
               </div>`
            : `<div class="stamp stamp-word">
                 <div class="stamp-label">The secret word is</div>
                 <div class="stamp-value">${escapeHtml(S.secretWord)}</div>
                 <div class="stamp-category">Category: ${escapeHtml(S.categoryUsed)}</div>
               </div>`
        }
        <p class="handoff-instructions">Memorize it, then hide the screen before you pass the phone on.</p>
        <div style="width:100%;">
          <button class="btn btn-outline" data-action="reveal-hide">Hide &amp; pass ${isLast ? "— start discussion" : "to the next player"}</button>
        </div>
      </div>
    </div>`;
  }

  /* ----------------------------- Discussion ------------------------------ */

  function renderQuestions() {
    const circumference = 2 * Math.PI * 100;
    const pct = S.timerSeconds / ANSWER_SECONDS;
    const offset = circumference * (1 - pct);
    const asker = S.players[S.questionAsker];
    const target = S.players[(S.questionAsker + 1) % S.players.length];
    const completed = (S.questionRound - 1) * S.players.length + S.questionAsker;
    const total = S.questionRounds * S.players.length;
    return `
    <div class="screen">
      ${brandMark()}
      <div class="timer-wrap">
        <div class="center-col">
          <div class="screen-title">Asking questions</div>
          <p class="screen-subtitle" style="margin-bottom:0;">Round ${S.questionRound} of ${S.questionRounds} · ${completed} of ${total} turns</p>
        </div>
        <div class="timer-ring-box">
          <svg viewBox="0 0 220 220">
            <circle class="timer-ring-bg" cx="110" cy="110" r="100"></circle>
            <circle id="timer-ring-fg" class="timer-ring-fg ${S.timerSeconds <= 10 ? "low" : ""}" cx="110" cy="110" r="100" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"></circle>
          </svg>
          <div class="timer-center"><div class="timer-digits" id="timer-digits">${fmtClock(S.timerSeconds)}</div><div class="timer-caption">${S.timerRunning ? "answering" : "ready"}</div></div>
        </div>
      </div>
      <div class="card question-card" style="margin-top:18px;">
        <div class="field-label">PLAYER ${S.questionAsker + 1} ASKS PLAYER ${(S.questionAsker + 1) % S.players.length + 1}</div>
        <div style="display:flex;justify-content:space-between;gap:12px;margin:8px 0 14px;">
          <div><div class="field-label">Asking</div><strong>${escapeHtml(asker.name)}</strong></div>
          <div style="text-align:right;"><div class="field-label">Answering</div><strong>${escapeHtml(target.name)}</strong></div>
        </div>
        ${S.currentQuestion ? `<div style="border:1px solid var(--amber);background:var(--amber-soft);border-radius:16px;padding:16px;margin:10px 0 14px;"><div class="field-label" style="color:var(--amber);">QUESTION FOR ${escapeHtml(target.name)}</div><div style="font-family:var(--font-display);font-size:1.25rem;line-height:1.4;">“${escapeHtml(S.currentQuestion)}”</div></div>` : `<div style="padding:12px;border:1px dashed var(--line);border-radius:14px;color:var(--text-faint);font-size:.9rem;margin-bottom:12px;">Generate a question. The answer timer starts when the question appears.</div>`}
        ${S.questionsExhausted ? `<div class="mode-desc">No unused questions remain in this category. Questions will not repeat.</div><button class="btn btn-amber" data-action="start-discussion">Start discussion</button>` : S.currentQuestion ? `<button class="btn btn-amber" data-action="question-next">${completed + 1 >= total ? "Finish questions" : "Next player"}</button>` : `<button class="btn btn-amber" data-action="generate-question">Generate question &amp; start timer</button>`}
      </div>
      <div class="btn-stack">
        ${S.currentQuestion ? `<button class="btn btn-outline" data-action="toggle-timer">${S.timerRunning ? "Pause answer timer" : "Resume answer timer"}</button>` : ""}
        <button class="btn btn-outline" data-action="start-discussion">Skip questions &amp; start discussion</button>
      </div>
    </div>`;
  }

  function renderDiscussion() {
    const circumference = 2 * Math.PI * 100;
    const pct = S.timerSeconds / DISCUSSION_SECONDS;
    const offset = circumference * (1 - pct);
    return `
    <div class="screen">
      ${brandMark()}
      <div class="timer-wrap">
        <div class="center-col">
          <div class="screen-title">Discussion time</div>
          <p class="screen-subtitle" style="margin-bottom:0;">Discuss your suspicions before voting.</p>
        </div>
        <div class="timer-ring-box">
          <svg viewBox="0 0 220 220">
            <circle class="timer-ring-bg" cx="110" cy="110" r="100"></circle>
            <circle id="timer-ring-fg" class="timer-ring-fg ${S.timerSeconds <= 20 ? "low" : ""}" cx="110" cy="110" r="100" stroke-dasharray="${circumference}" stroke-dashoffset="${offset}"></circle>
          </svg>
          <div class="timer-center"><div class="timer-digits" id="timer-digits">${fmtClock(S.timerSeconds)}</div><div class="timer-caption">${S.timerRunning ? "discussing" : "paused"}</div></div>
        </div>
      </div>
      <div class="card question-card" style="margin-top:18px;"><div class="field-label">DISCUSSION</div><p>Share clues, challenge answers, and decide who you think is the imposter.</p><button class="btn btn-amber" data-action="go-voting">Proceed to vote</button></div>
      <div class="btn-stack"><button class="btn btn-outline" data-action="toggle-timer">${S.timerRunning ? "Pause timer" : "Resume timer"}</button><button class="btn btn-outline" data-action="go-voting">End discussion &amp; vote</button></div>
    </div>`;
  }

  /* ------------------------------- Voting --------------------------------- */

  function renderVoteHandoff() {
    const voter = S.eligibleVoterOrder[S.voterIndex];
    const name = playerName(voter);
    return `
    <div class="screen">
      <div class="handoff-screen">
        <div class="eye-mark"></div>
        <div class="handoff-kicker">${S.voteRound > 1 ? "Re-vote — pass the phone to" : "Pass the phone to"}</div>
        <div class="handoff-name">${name}</div>
        <p class="handoff-instructions">Vote privately. No one else should see your pick.</p>
        ${renderProgressDots(S.voterIndex, S.eligibleVoterOrder.length)}
        <div style="width:100%; margin-top: 10px;">
          <button class="btn btn-amber" data-action="vote-show">I'm ${name} — cast my vote</button>
        </div>
      </div>
    </div>`;
  }

  function renderVote() {
    const voter = S.eligibleVoterOrder[S.voterIndex];
    const options = S.players
      .map((p, i) => ({ p, i }))
      .filter(({ i }) => i !== voter);
    return `
    <div class="screen">
      <div class="screen-title">Who's the imposter?</div>
      <p class="screen-subtitle">Tap a name to vote. You can't vote for yourself.</p>
      <div class="vote-grid">
        ${options
          .map(
            ({ p, i }) => `
          <button class="vote-option" data-action="cast-vote" data-target="${i}">
            <span>${escapeHtml(p.name)}</span><span class="vote-check">✓</span>
          </button>`
          )
          .join("")}
      </div>
    </div>`;
  }

  function renderTieDefense() {
    const names = S.tiedIndices.map((i) => escapeHtml(S.players[i].name));
    return `
    <div class="screen">
      <div class="screen-title">It's a tie</div>
      <p class="screen-subtitle">${names.join(" and ")} received the most votes. Each of them gets a moment to defend themselves out loud before everyone votes again.</p>
      <div class="card">
        <div class="reveal-list">
          ${names.map((n) => `<div class="reveal-list-row"><span>${n}</span><span class="chip">on trial</span></div>`).join("")}
        </div>
      </div>
      <p class="screen-subtitle">${S.voteRound === 1 ? "If the next vote ties again, no one will be eliminated and the imposter(s) win by default." : ""}</p>
      <div class="btn-stack">
        <button class="btn btn-amber" data-action="start-revote">Start the re-vote</button>
      </div>
    </div>`;
  }

  /* ----------------------------- Vote results ----------------------------- */

  function renderVoteResultsAsCard() {
    const counts = S.lastTallyCounts || [];
    const maxCount = Math.max(...counts, 1);
    return `
      <div class="card">
        ${S.players
          .map((p, i) => {
            const c = counts[i] || 0;
            const isOut = i === S.eliminatedIndex;
            return `
            <div class="tally-row">
              <div class="tally-top"><span>${escapeHtml(p.name)}</span><span>${c} vote${c === 1 ? "" : "s"}</span></div>
              <div class="tally-bar-track"><div class="tally-bar-fill ${isOut ? "out" : ""}" style="width:${(c / maxCount) * 100}%"></div></div>
            </div>`;
          })
          .join("")}
      </div>`;
  }

  function renderVoteResults() {
    const eliminated = S.players[S.eliminatedIndex];
    return `
    <div class="screen">
      <div class="screen-title">The votes are in</div>
      <p class="screen-subtitle"><strong>${escapeHtml(eliminated.name)}</strong> received the most votes and is eliminated from the round.</p>
      ${renderVoteResultsAsCard()}
      <div class="btn-stack">
        <button class="btn btn-amber" data-action="proceed-after-results">Reveal their role</button>
      </div>
    </div>`;
  }

  /* --------------------------- Imposter challenge -------------------------- */

  function renderChallengeHandoff() {
    const guesser = S.guesserIndex !== null ? S.guesserIndex : S.eliminatedIndex;
    const name = playerName(guesser);
    return `
    <div class="screen">
      <div class="handoff-screen">
        <div class="eye-mark"></div>
        <div class="handoff-kicker">Pass the phone to</div>
        <div class="handoff-name">${name}</div>
        <p class="handoff-instructions">The selected imposter gets one private chance to guess the secret word. Hide the screen from everyone else.</p>
        <div style="width:100%; margin-top: 10px;">
          <button class="btn btn-danger" data-action="challenge-show">I'm ${name} — face the verdict</button>
        </div>
      </div>
    </div>`;
  }

  function renderChallenge() {
    const guesser = S.guesserIndex !== null ? S.guesserIndex : S.eliminatedIndex;
    const name = playerName(guesser);
    return `
    <div class="screen">
      <div class="challenge-screen">
        <div class="stamp stamp-imposter" style="width:100%;">
          <div class="stamp-label">Final guess</div>
          <div class="stamp-value" style="font-size:1.6rem;">${name}, you're the selected imposter.</div>
          <div class="stamp-category">Guess the secret word correctly to win the round.</div>
        </div>
        <input id="guess-input" class="guess-input" type="text" placeholder="Type your guess" autocomplete="off">
        <div style="width:100%;">
          <button class="btn btn-amber" data-action="submit-guess">Lock in guess</button>
        </div>
      </div>
    </div>`;
  }

  /* -------------------------------- Game over ------------------------------ */

  const OUTCOME_COPY = {
    coop_no_imposters: {
      tone: "win",
      title: "Everyone wins",
      sub: "There were no imposters this round. Every player knew the word — a round with nothing to hide.",
    },
    coop_all_imposters: {
      tone: "neutral",
      title: "Total chaos — it's a draw",
      sub: "Every single player was an imposter. No one knew the real word, so no one can take the win.",
    },
    imposter_win_wrong_vote: {
      tone: "lose",
      title: "The imposter(s) win",
      sub: "The group voted out someone innocent. The real imposter(s) got away with it.",
    },
    imposter_win_correct_guess: {
      tone: "lose",
      title: "The imposter(s) win",
      sub: "Caught — but they guessed the secret word correctly and stole the win anyway.",
    },
    normal_win_wrong_guess: {
      tone: "win",
      title: "The crew wins",
      sub: "The imposter was caught and failed to guess the secret word.",
    },
    inconclusive_vote: {
      tone: "lose",
      title: "No one eliminated — imposter(s) win",
      sub: "The second vote tied again, so no one was eliminated. The imposter(s) win by staying hidden.",
    },
  };

  function renderLeaderboard() {
    const leaderboard = getLeaderboard();
    if (!leaderboard.length) {
      return `<div class="card"><div class="field-label">Leaderboard</div><p class="screen-subtitle" style="margin-bottom:0;">No points yet. Correct votes and escaped imposters earn points.</p></div>`;
    }
    const highest = Number(leaderboard[0].points) || 0;
    const leaders = leaderboard.filter((entry) => (Number(entry.points) || 0) === highest);
    const leaderText = leaders.map((entry) => escapeHtml(entry.name)).join(" and ");
    return `
      <div class="card">
        <div class="field-label">Leaderboard</div>
        <div class="mode-desc" style="margin-bottom:12px;">${highest > 0 ? `Current ${leaders.length > 1 ? "leaders" : "leader"}: <strong>${leaderText}</strong> · ${highest} points` : "No points yet."}</div>
        <div class="reveal-list">
          ${leaderboard.map((entry, index) => `
            <div class="reveal-list-row">
              <span>${index + 1}. ${escapeHtml(entry.name)}</span>
              <strong>${Number(entry.points) || 0} pts</strong>
            </div>`).join("")}
        </div>
        <p class="stepper-caption" style="margin-top:12px;">Each successful reward is worth 10 more points than the previous one: 10, 20, 30, and so on.</p>
      </div>`;
  }

  function renderGameOver() {
    const copy = OUTCOME_COPY[S.outcome] || { tone: "neutral", title: "Round over", sub: "" };
    return `
    <div class="screen scroll-area">
      ${brandMark()}
      <div class="verdict-banner ${copy.tone}" style="margin-top:18px;">
        <div class="verdict-title">${copy.title}</div>
        <div class="verdict-sub">${copy.sub}</div>
      </div>

      ${S.guesserIndex !== null ? `<div class="card"><div class="field-label">Final guess</div><div class="mode-desc">${escapeHtml(S.players[S.guesserIndex].name)} ${S.outcome === "imposter_win_correct_guess" ? "guessed correctly and won the round." : "did not guess the secret word."}</div></div>` : ""}

      <div class="card">
        <div class="field-label">The secret word was</div>
        <div class="stamp-value" style="font-size:1.4rem;">${S.imposterCount === S.players.length ? "— none, everyone was an imposter —" : escapeHtml(S.secretWord)}</div>
        <div class="stamp-category" style="margin-top:6px;">Category: ${escapeHtml(S.categoryUsed)}</div>
      </div>

      <div class="card">
        <div class="field-label">Every role, revealed</div>
        <div class="reveal-list">
          ${S.players
            .map(
              (p, i) => `
            <div class="reveal-list-row">
              <span>${escapeHtml(p.name)}${i === S.eliminatedIndex ? " (eliminated)" : ""}</span>
              <span class="role-tag ${p.isImposter ? "imposter" : "normal"}">${p.isImposter ? "Imposter" : "Normal"}</span>
            </div>`
            )
            .join("")}
        </div>
      </div>

      ${renderLeaderboard()}

      <div class="btn-stack">
        <button class="btn btn-amber" data-action="continue-playing">Continue playing — same players</button>
        <button class="btn btn-outline" data-action="new-setup">New game — keep scores</button>
        <button class="btn btn-outline" data-action="reset-scores">Reset scores</button>
      </div>
    </div>`;
  }

  /* ============================================================
     EVENT HANDLING
     ============================================================ */

  function afterRender() {
    updateTimerDom();
  }

  function onClick(e) {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");

    switch (action) {
      case "player-count-dec":
        setPlayerCount(S.playerCount - 1);
        break;
      case "player-count-inc":
        setPlayerCount(S.playerCount + 1);
        break;
      case "question-rounds-dec": S.questionRounds = Math.max(1, S.questionRounds - 1); render(); break;
      case "question-rounds-inc": S.questionRounds = Math.min(10, S.questionRounds + 1); render(); break;
      case "set-mode":
        setMode(btn.getAttribute("data-mode"));
        break;
      case "imposter-count-dec":
        setManualImposterCount(S.manualImposterCount - 1);
        break;
      case "imposter-count-inc":
        setManualImposterCount(S.manualImposterCount + 1);
        break;
      case "set-category":
        setCategory(btn.getAttribute("data-cat") || null);
        break;
      case "open-manage":
        S.manageOpen = true;
        render();
        break;
      case "close-manage":
        S.manageOpen = false;
        render();
        break;
      case "manage-select":
        S.manageSelectedCategory = btn.getAttribute("data-cat");
        S.manageNewWords = "";
        render();
        break;
      case "manage-add-words": {
        const cat = btn.getAttribute("data-cat");
        const textarea = document.getElementById("manage-words-input");
        addWordsToCategory(cat, textarea ? textarea.value : "");
        break;
      }
      case "manage-create-category": {
        const nameEl = document.getElementById("manage-new-cat-name");
        const wordsEl = document.getElementById("manage-new-cat-words");
        createCategory(nameEl ? nameEl.value : "", wordsEl ? wordsEl.value : "");
        break;
      }
      case "start-game":
        startGame();
        break;
      case "reveal-show":
        S.screen = "reveal";
        render();
        break;
      case "reveal-hide":
        advanceReveal();
        break;
      case "toggle-timer":
        toggleTimerPause();
        break;
      case "generate-question": generateDiscussionQuestion(); break;
      case "question-next": completeQuestionTurn(); break;
      case "start-discussion":
        beginDiscussion();
        break;
      case "go-voting":
        goToVoting();
        break;
      case "skip-to-vote":
        beginDiscussion();
        break;
      case "vote-show":
        advanceToVoteScreen();
        break;
      case "cast-vote":
        castVote(parseInt(btn.getAttribute("data-target"), 10));
        break;
      case "start-revote":
        startRevote();
        break;
      case "proceed-after-results":
        proceedFromVoteResults();
        break;
      case "challenge-show":
        advanceToChallengeScreen();
        break;
      case "submit-guess": {
        const input = document.getElementById("guess-input");
        submitGuess(input ? input.value : "");
        break;
      }
      case "play-again":
      case "continue-playing":
        playAgainSamePlayers();
        break;
      case "reset-scores":
        resetScores();
        break;
      case "new-setup":
        resetToSetup();
        break;
    }
  }

  function onInput(e) {
    const t = e.target;
    if (t.matches("[data-name-index]")) {
      const idx = parseInt(t.getAttribute("data-name-index"), 10);
      S.names[idx] = t.value;
    } else if (t.id === "question-target") {
      S.questionTarget = Math.max(0, Math.min(S.players.length - 1, parseInt(t.value, 10) || 0));
    } else if (t.id === "manage-words-input") {
      S.manageNewWords = t.value;
    } else if (t.id === "manage-new-cat-name") {
      S.manageNewCategoryName = t.value;
    }
  }

  function onKeydown(e) {
    if (e.key === "Enter" && e.target && e.target.id === "guess-input") {
      submitGuess(e.target.value);
    }
  }

  function addWordsToCategory(categoryName, rawText) {
    const words = parseWordList(rawText);
    if (!categoryName || words.length === 0) return;
    const custom = loadCustomCategories();
    const isBuiltIn = CATEGORY_ORDER.includes(categoryName);
    if (isBuiltIn) {
      // Built-in categories get extended via the custom-store overlay too,
      // so the original words.js file never needs to change for this to work.
      custom[categoryName] = (custom[categoryName] || []).concat(words);
    } else {
      custom[categoryName] = (custom[categoryName] || []).concat(words);
    }
    saveCustomCategories(custom);
    S.manageNewWords = "";
    render();
  }

  function createCategory(name, rawText) {
    name = (name || "").trim();
    if (!name) return;
    const words = parseWordList(rawText);
    const custom = loadCustomCategories();
    custom[name] = (custom[name] || []).concat(words);
    saveCustomCategories(custom);
    S.manageNewCategoryName = "";
    S.manageSelectedCategory = name;
    render();
  }

  function parseWordList(raw) {
    return (raw || "")
      .split(/[,\n]/)
      .map((w) => w.trim())
      .filter((w) => w.length > 0);
  }

  /* ============================================================
     PRIVACY GUARD — auto-cover sensitive screens when the app
     is backgrounded, so a secret can't be left on screen.
     ============================================================ */

  function guardEl() {
    return document.getElementById("privacy-guard");
  }

  function showGuard() {
    const el = guardEl();
    if (el) el.classList.add("visible");
  }

  function hideGuard() {
    const el = guardEl();
    if (el) el.classList.remove("visible");
  }

  function onPossibleBackground() {
    const isHidden = document.hidden || !document.hasFocus();
    if (!isHidden) return;
    if (SENSITIVE_SCREENS.includes(S.screen)) {
      S.screen = COVER_FOR[S.screen];
      render();
    }
    showGuard();
  }

  /* ============================================================
     BOOT
     ============================================================ */

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      // Relative path so this also works if the game is hosted in a sub-folder.
      navigator.serviceWorker.register("sw.js").catch(() => {
        /* offline install step failed silently — game still works online */
      });
    }
  }

  function init() {
    restoreLastSetup();
    document.getElementById("app").addEventListener("click", onClick);
    document.addEventListener("input", onInput);
    document.addEventListener("keydown", onKeydown);
    document.addEventListener("visibilitychange", onPossibleBackground);
    window.addEventListener("blur", onPossibleBackground);
    const resumeBtn = document.getElementById("privacy-resume-btn");
    if (resumeBtn) resumeBtn.addEventListener("click", hideGuard);
    render();
    registerServiceWorker();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
