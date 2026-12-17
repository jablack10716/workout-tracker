import React, { useState, useEffect } from 'react';
import { View, Text, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { supabase } from '../../src/lib/supabase';
import {
  ChevronLeft,
  Dumbbell,
  Flame,
  Clock,
  Calendar,
  Sparkles,
  Layers,
  TrendingUp,
  Award,
  Trophy,
  ArrowRightLeft,
  ArrowDown,
  Zap,
} from 'lucide-react-native';
import {
  calculateEstimated1RM,
  getSetTonnage,
  isWorkingCompletedSet,
  MUSCLE_GROUPS,
  normalizeMuscleGroup,
} from '../../src/utils/analyticsEngine';

function renderSetBadges(st: any, isBodyweightOnly?: boolean) {
  const sType = st.set_type || 'normal';
  const rirVal = st.rir;

  return (
    <View className="flex-row items-center flex-wrap gap-1.5">
      {isBodyweightOnly && (
        <View className="bg-slate-700/80 px-1.5 py-0.5 rounded border border-slate-600/60">
          <Text className="text-slate-200 font-bold text-[10px]">BW</Text>
        </View>
      )}
      {sType === 'warmup' && (
        <View className="bg-amber-500/20 px-1.5 py-0.5 rounded border border-amber-500/40">
          <Text className="text-amber-300 font-bold text-[10px]">WARMUP</Text>
        </View>
      )}
      {sType === 'drop' && (
        <View className="bg-sky-500/20 px-1.5 py-0.5 rounded border border-sky-500/40">
          <Text className="text-sky-300 font-bold text-[10px]">DROP</Text>
        </View>
      )}
      {sType === 'failure' && (
        <View className="bg-rose-500/20 px-1.5 py-0.5 rounded border border-rose-500/40">
          <Text className="text-rose-300 font-bold text-[10px]">FAIL</Text>
        </View>
      )}
      {rirVal !== null && rirVal !== undefined && (
        <View className="bg-indigo-500/20 px-1.5 py-0.5 rounded border border-indigo-500/40">
          <Text className="text-indigo-200 font-bold text-[10px]">
            {Number(rirVal) >= 4 ? '4+' : rirVal} RIR
          </Text>
        </View>
      )}
    </View>
  );
}

export default function SessionDetailScreen() {
  const { id } = useLocalSearchParams();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [session, setSession] = useState<any>(null);
  const [previousCycleSession, setPreviousCycleSession] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (id) loadSessionDetail();
  }, [id]);

  const loadSessionDetail = async () => {
    setLoading(true);
    const { data: currentSession, error } = await supabase
      .from('sessions')
      .select(
        '*, routines(name), routine_days(day_number, name), session_exercises(*, exercises(*, exercise_muscle_groups(*)), session_sets(*))'
      )
      .eq('id', id)
      .single();

    if (!error && currentSession) {
      setSession(currentSession);

      // Fetch previous cycle session on the same routine day if available
      if (currentSession.routine_id && currentSession.cycle_number > 1) {
        const prevCycleNum = currentSession.cycle_number - 1;
        const query = supabase
          .from('sessions')
          .select(
            '*, session_exercises(*, exercises(*), session_sets(*))'
          )
          .eq('user_id', currentSession.user_id)
          .eq('routine_id', currentSession.routine_id)
          .eq('cycle_number', prevCycleNum)
          .limit(1);

        if (currentSession.routine_day_id) {
          query.eq('routine_day_id', currentSession.routine_day_id);
        }

        const { data: prevData } = await query;
        if (prevData && prevData.length > 0) {
          setPreviousCycleSession(prevData[0]);
        }
      }
    }
    setLoading(false);
  };

  if (loading) {
    return (
      <View className="flex-1 bg-slate-950 justify-center items-center">
        <ActivityIndicator size="large" color="#3b82f6" />
      </View>
    );
  }

  if (!session) {
    return (
      <View className="flex-1 bg-slate-950 justify-center items-center p-6">
        <Text className="text-slate-400">Workout session not found.</Text>
        <TouchableOpacity onPress={() => router.back()} className="mt-4 bg-slate-800 px-4 py-2 rounded-xl">
          <Text className="text-white">Go Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const dateStr = new Date(session.started_at).toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  // Calculate session metrics
  let totalVolume = 0;
  let completedSetsCount = 0;
  const muscleSets: Record<string, number> = {};
  MUSCLE_GROUPS.forEach((g) => (muscleSets[g] = 0));

  (session.session_exercises || []).forEach((se: any) => {
    const muscleMappings: Array<{ muscle_group: string; fraction: number }> =
      se.exercises?.exercise_muscle_groups || [];
    const isUnilateral = Boolean(se.exercises?.is_unilateral);

    (se.session_sets || []).forEach((st: any) => {
      if (isWorkingCompletedSet(st)) {
        completedSetsCount++;
        const w = Number(st.weight) || 0;
        const r = Number(st.reps) || 0;
        totalVolume += getSetTonnage(w, r, isUnilateral);

        if (muscleMappings.length > 0) {
          muscleMappings.forEach((m) => {
            const grp = normalizeMuscleGroup(m.muscle_group);
            const frac = Number(m.fraction) || 1.0;
            if (muscleSets[grp] !== undefined) {
              muscleSets[grp] += frac;
            }
          });
        }
      }
    });
  });

  const durationSecs =
    session.duration_seconds ||
    (session.completed_at && session.started_at
      ? Math.max(
          Math.round(
            (new Date(session.completed_at).getTime() -
              new Date(session.started_at).getTime()) /
              1000
          ),
          0
        )
      : 1800);
  const mins = Math.max(Math.round(durationSecs / 60), 1);
  const density = mins > 0 ? Math.round(totalVolume / mins) : 0;

  // Previous Cycle Comparison
  let prevTotalVolume = 0;
  if (previousCycleSession) {
    (previousCycleSession.session_exercises || []).forEach((se: any) => {
      const isUnilateral = Boolean(se.exercises?.is_unilateral);
      (se.session_sets || []).forEach((st: any) => {
        if (isWorkingCompletedSet(st)) {
          prevTotalVolume += getSetTonnage(
            Number(st.weight) || 0,
            Number(st.reps) || 0,
            isUnilateral
          );
        }
      });
    });
  }

  const volumeGrowthPct =
    prevTotalVolume > 0
      ? Math.round(((totalVolume - prevTotalVolume) / prevTotalVolume) * 100)
      : null;

  return (
    <View className="flex-1 bg-slate-950 px-4 pb-4" style={{ paddingTop: Math.max(insets.top, 16) }}>
      {/* Navigation Header */}
      <View className="flex-row items-center justify-between mb-5">
        <View className="flex-row items-center flex-1 mr-3 min-w-0">
          <TouchableOpacity
            onPress={() => router.back()}
            className="p-2 bg-slate-900 rounded-full mr-3 border border-slate-800 shrink-0"
          >
            <ChevronLeft color="#94a3b8" size={20} />
          </TouchableOpacity>
          <View className="flex-1 min-w-0">
            <Text className="text-blue-500 text-xs font-bold uppercase tracking-wider mb-0.5" numberOfLines={1}>
              Best Damn Workout Tracker Ever
            </Text>
            <Text className="text-white text-xl font-extrabold" numberOfLines={1}>
              {session.routines?.name || 'Workout'} • Cycle {session.cycle_number}
            </Text>
            <Text className="text-slate-400 text-xs">{dateStr}</Text>
          </View>
        </View>

        {session.routine_id && (
          <TouchableOpacity
            onPress={() =>
              router.push({
                pathname: '/history/compare',
                params: {
                  routine_id: session.routine_id,
                  day_number: session.routine_days?.day_number || session.day_order || 1,
                  routine_day_id: session.routine_day_id || '',
                },
              })
            }
            className="bg-indigo-600/30 border border-indigo-500/40 px-3 py-1.5 rounded-full flex-row items-center shrink-0"
          >
            <ArrowRightLeft color="#a78bfa" size={14} className="mr-1" />
            <Text className="text-indigo-300 font-bold text-xs">Compare</Text>
          </TouchableOpacity>
        )}
      </View>

      <ScrollView className="flex-1" showsVerticalScrollIndicator={false}>
        {/* 4-KPI Metric Row */}
        <View className="flex-row gap-2.5 mb-5">
          <View className="flex-1 bg-slate-900/90 p-3 rounded-2xl border border-slate-800 items-center">
            <Flame color="#f97316" size={18} className="mb-0.5" />
            <Text className="text-white font-black text-base" numberOfLines={1}>
              {Math.round(totalVolume).toLocaleString()}
            </Text>
            <Text className="text-slate-400 text-[10px] uppercase font-bold">Tonnage (lbs)</Text>
          </View>

          <View className="flex-1 bg-slate-900/90 p-3 rounded-2xl border border-slate-800 items-center">
            <Dumbbell color="#3b82f6" size={18} className="mb-0.5" />
            <Text className="text-white font-black text-base">{completedSetsCount}</Text>
            <Text className="text-slate-400 text-[10px] uppercase font-bold">Sets</Text>
          </View>

          <View className="flex-1 bg-slate-900/90 p-3 rounded-2xl border border-slate-800 items-center">
            <Clock color="#a78bfa" size={18} className="mb-0.5" />
            <Text className="text-white font-black text-base">{mins}m</Text>
            <Text className="text-slate-400 text-[10px] uppercase font-bold">Duration</Text>
          </View>

          <View className="flex-1 bg-slate-900/90 p-3 rounded-2xl border border-slate-800 items-center">
            <Zap color="#34d399" size={18} className="mb-0.5" />
            <Text className="text-white font-black text-base" numberOfLines={1}>{density}</Text>
            <Text className="text-slate-400 text-[10px] uppercase font-bold">lbs/min</Text>
          </View>
        </View>

        {/* Previous Cycle Progression Badge */}
        {previousCycleSession && volumeGrowthPct !== null && (
          <View className="bg-gradient-to-r from-indigo-950/60 to-purple-950/40 p-4 rounded-2xl border border-indigo-500/30 mb-5 flex-row justify-between items-center">
            <View className="flex-row items-center flex-1 mr-2">
              <Sparkles color="#c084fc" size={18} className="mr-2" />
              <View>
                <Text className="text-white font-bold text-xs">
                  Progressive Overload vs Cycle {previousCycleSession.cycle_number}
                </Text>
                <Text className="text-purple-200/80 text-[11px]">
                  Prev: {Math.round(prevTotalVolume).toLocaleString()} lbs → Current: {Math.round(totalVolume).toLocaleString()} lbs
                </Text>
              </View>
            </View>
            <View
              className={`px-2.5 py-1 rounded-xl flex-row items-center ${
                volumeGrowthPct >= 0 ? 'bg-emerald-500/20' : 'bg-rose-500/20'
              }`}
            >
              <TrendingUp
                color={volumeGrowthPct >= 0 ? '#10b981' : '#f43f5e'}
                size={14}
                className="mr-1"
              />
              <Text
                className={`font-black text-xs ${
                  volumeGrowthPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {volumeGrowthPct >= 0 ? `+${volumeGrowthPct}%` : `${volumeGrowthPct}%`}
              </Text>
            </View>
          </View>
        )}

        {/* Muscle Volume Breakdown for this Session */}
        <View className="bg-slate-900/80 p-4 rounded-3xl border border-slate-800/90 mb-5">
          <Text className="text-slate-300 text-xs font-bold uppercase tracking-wider mb-3">
            Muscle Volume Stimulus (Session Attribution)
          </Text>
          <View className="space-y-2">
            {MUSCLE_GROUPS.filter((g) => (muscleSets[g] || 0) > 0).map((g) => {
              const sets = Math.round((muscleSets[g] || 0) * 10) / 10;
              const barPct = Math.min(100, (sets / 10) * 100);
              return (
                <View key={g}>
                  <View className="flex-row justify-between items-center mb-1">
                    <Text className="text-slate-200 text-xs font-semibold">{g}</Text>
                    <Text className="text-indigo-400 font-bold text-xs">{sets} working sets</Text>
                  </View>
                  <View className="h-2 bg-slate-800 rounded-full overflow-hidden">
                    <View
                      className="h-full rounded-full bg-indigo-500"
                      style={{ width: `${barPct}%` }}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        </View>

        {/* Exercise Set Detail Breakdown */}
        <Text className="text-white text-lg font-bold mb-3">Exercise Performance Details</Text>

        {(() => {
          const sessionExercises = session.session_exercises || [];
          const supersetCounts: Record<string, number> = {};
          sessionExercises.forEach((se: any) => {
            if (se.superset_id) {
              supersetCounts[se.superset_id] = (supersetCounts[se.superset_id] || 0) + 1;
            }
          });

          const supersetLetterMap: Record<string, string> = {};
          let letterCode = 65; // 'A'

          sessionExercises.forEach((se: any) => {
            if (
              se.superset_id &&
              (supersetCounts[se.superset_id] || 0) >= 2 &&
              !supersetLetterMap[se.superset_id]
            ) {
              supersetLetterMap[se.superset_id] = String.fromCharCode(letterCode++);
            }
          });

          const processedSupersets = new Set<string>();
          const elements: any[] = [];

          for (let i = 0; i < sessionExercises.length; i++) {
            const se = sessionExercises[i];
            const isValidSuperset = Boolean(
              se.superset_id && (supersetCounts[se.superset_id] || 0) >= 2
            );

            if (!isValidSuperset) {
              // Calculate top working e1RM for this exercise (exclude warmup sets)
              let topE1RM = 0;
              let topWeight = 0;
              const sortedSets = [...(se.session_sets || [])].sort(
                (a: any, b: any) => (a.set_number || 0) - (b.set_number || 0)
              );
              sortedSets.forEach((st: any) => {
                if (isWorkingCompletedSet(st)) {
                  const w = Number(st.weight) || 0;
                  const r = Number(st.reps) || 0;
                  const curE1RM = calculateEstimated1RM(w, r);
                  if (curE1RM > topE1RM) topE1RM = curE1RM;
                  if (w > topWeight) topWeight = w;
                }
              });

              elements.push(
                <View
                  key={se.id || `standalone_${i}`}
                  className="bg-slate-900/80 p-4 rounded-2xl border border-slate-800/90 mb-4 shadow-sm"
                >
                  <View className="flex-row justify-between items-center mb-3">
                    <View className="flex-row items-center flex-1 mr-2">
                      <Text className="text-white font-bold text-base flex-shrink" numberOfLines={1}>
                        {se.exercises?.name || 'Exercise'}
                      </Text>
                      {se.exercises?.is_unilateral && (
                        <View className="ml-2 bg-cyan-500/15 border border-cyan-500/30 px-1.5 py-0.5 rounded">
                          <Text className="text-cyan-300 text-[9px] font-extrabold uppercase">
                            PER SIDE
                          </Text>
                        </View>
                      )}
                    </View>
                    {topE1RM > 0 && !se.exercises?.is_bodyweight_only && (
                      <View className="bg-blue-500/10 px-2.5 py-1 rounded-xl border border-blue-500/30">
                        <Text className="text-blue-300 font-extrabold text-xs">
                          Est. 1RM: {Math.round(topE1RM)} lbs
                        </Text>
                      </View>
                    )}
                  </View>

                  {/* Sets list */}
                  <View className="space-y-1.5">
                    {sortedSets.map((st: any) => (
                      <View
                        key={st.id || st.set_number}
                        className={`flex-row justify-between items-center px-3 py-2 rounded-xl mb-1 ${
                          (st.set_type || 'normal') === 'warmup'
                            ? 'bg-amber-950/20 border border-amber-500/20'
                            : 'bg-slate-800/50'
                        }`}
                      >
                        <View className="flex-row items-center gap-2 flex-1 mr-2">
                          <Text className="text-slate-400 font-bold text-xs">Set {st.set_number}</Text>
                          {renderSetBadges(st, se.exercises?.is_bodyweight_only)}
                        </View>
                        <Text className="text-white font-black text-sm">
                          {se.exercises?.is_bodyweight_only
                            ? 'Bodyweight'
                            : `${st.weight} lbs${se.exercises?.is_unilateral ? ' ea' : ''}`}{' '}
                          × {st.reps} reps
                        </Text>
                      </View>
                    ))}
                  </View>

                  {(se.next_target_weight || se.next_target_reps) && (
                    <View className="mt-3 pt-2.5 border-t border-slate-800 flex-row items-center justify-between">
                      <View className="flex-row items-center">
                        <Sparkles color="#a78bfa" size={14} className="mr-1.5" />
                        <Text className="text-purple-300 text-xs font-semibold">
                          Recorded Next Target
                        </Text>
                      </View>
                      <Text className="text-white font-bold text-xs">
                        {se.exercises?.is_bodyweight_only
                          ? `${se.next_target_reps ?? '—'} reps`
                          : se.next_target_weight && se.next_target_reps
                          ? `${se.next_target_weight} lbs${se.exercises?.is_unilateral ? ' ea' : ''} × ${se.next_target_reps} reps`
                          : se.next_target_weight
                          ? `${se.next_target_weight} lbs${se.exercises?.is_unilateral ? ' ea' : ''}`
                          : `${se.next_target_reps} reps`}
                      </Text>
                    </View>
                  )}
                </View>
              );
            } else if (se.superset_id && !processedSupersets.has(se.superset_id)) {
              processedSupersets.add(se.superset_id);
              const sId = se.superset_id;
              const letter = supersetLetterMap[sId] || 'A';
              const groupItems = sessionExercises
                .filter((item: any) => item.superset_id === sId)
                .sort((a: any, b: any) => (a.superset_order || 1) - (b.superset_order || 1));

              const preparedGroup = groupItems.map((groupEx: any, subIdx: number) => {
                const slotTag = `${letter}${groupEx.superset_order || subIdx + 1}`;
                const sortedSets = [...(groupEx.session_sets || [])].sort(
                  (a: any, b: any) => (a.set_number || 0) - (b.set_number || 0)
                );
                let topE1RM = 0;
                sortedSets.forEach((st: any) => {
                  if (isWorkingCompletedSet(st)) {
                    const curE1RM = calculateEstimated1RM(
                      Number(st.weight) || 0,
                      Number(st.reps) || 0
                    );
                    if (curE1RM > topE1RM) topE1RM = curE1RM;
                  }
                });
                return {
                  groupEx,
                  slotTag,
                  sortedSets,
                  topE1RM,
                };
              });

              const maxRounds = Math.max(
                ...preparedGroup.map((g: any) => g.sortedSets.length),
                0
              );

              elements.push(
                <View
                  key={`superset_${sId}`}
                  className="bg-indigo-950/20 border-2 border-indigo-500/40 rounded-3xl p-4 mb-4"
                >
                  {/* Superset Header */}
                  <View className="mb-3 pb-3 border-b border-indigo-500/25">
                    <View className="flex-row justify-between items-center flex-wrap gap-1.5 mb-2.5">
                      <View className="flex-row items-center flex-wrap gap-1.5">
                        <View className="bg-indigo-600 px-2.5 py-1 rounded-lg flex-row items-center">
                          <Layers color="white" size={12} className="mr-1" />
                          <Text className="text-white font-extrabold text-xs tracking-wider">
                            SUPERSET {letter}
                          </Text>
                        </View>
                        <View className="bg-indigo-500/20 px-2 py-0.5 rounded-lg border border-indigo-500/30">
                          <Text className="text-indigo-300 text-[10px] font-bold">
                            {preparedGroup.length} Exercises • {maxRounds} Rounds
                          </Text>
                        </View>
                      </View>
                    </View>

                    {/* Compact Per-Lift Summary & Est. 1RM / Next Target */}
                    <View className="gap-1.5">
                      {preparedGroup.map(({ groupEx, slotTag, topE1RM }: any, idx: number) => (
                        <View
                          key={groupEx.id || `hdr_${idx}`}
                          className="bg-slate-900/80 px-3 py-2 rounded-xl border border-indigo-500/20"
                        >
                          <View className="flex-row items-center justify-between flex-wrap gap-1.5">
                            <View className="flex-row items-center flex-1 mr-2 min-w-0">
                              <View className="bg-indigo-500/30 border border-indigo-500/50 px-1.5 py-0.5 rounded mr-2">
                                <Text className="text-indigo-300 font-mono font-bold text-[10px]">
                                  {slotTag}
                                </Text>
                              </View>
                              <Text
                                className="text-white font-bold text-xs flex-shrink"
                                numberOfLines={1}
                              >
                                {groupEx.exercises?.name || 'Exercise'}
                              </Text>
                              {groupEx.exercises?.is_unilateral && (
                                <View className="ml-1.5 bg-cyan-500/15 border border-cyan-500/30 px-1.5 py-0.5 rounded shrink-0">
                                  <Text className="text-cyan-300 text-[8px] font-extrabold uppercase">
                                    PER SIDE
                                  </Text>
                                </View>
                              )}
                            </View>
                            {topE1RM > 0 && !groupEx.exercises?.is_bodyweight_only && (
                              <View className="bg-blue-500/10 px-2 py-0.5 rounded-lg border border-blue-500/30 shrink-0">
                                <Text className="text-blue-300 font-extrabold text-[10px]">
                                  Est. 1RM: {Math.round(topE1RM)} lbs
                                </Text>
                              </View>
                            )}
                          </View>

                          {(groupEx.next_target_weight || groupEx.next_target_reps) && (
                            <View className="mt-1.5 pt-1.5 border-t border-slate-800/80 flex-row items-center justify-between">
                              <View className="flex-row items-center">
                                <Sparkles color="#a78bfa" size={11} className="mr-1" />
                                <Text className="text-purple-300 text-[11px] font-semibold">
                                  Recorded Next Target
                                </Text>
                              </View>
                              <Text className="text-white font-bold text-[11px]">
                                {groupEx.exercises?.is_bodyweight_only
                                  ? `${groupEx.next_target_reps ?? '—'} reps`
                                  : groupEx.next_target_weight && groupEx.next_target_reps
                                  ? `${groupEx.next_target_weight} lbs${groupEx.exercises?.is_unilateral ? ' ea' : ''} × ${groupEx.next_target_reps} reps`
                                  : groupEx.next_target_weight
                                  ? `${groupEx.next_target_weight} lbs${groupEx.exercises?.is_unilateral ? ' ea' : ''}`
                                  : `${groupEx.next_target_reps} reps`}
                              </Text>
                            </View>
                          )}
                        </View>
                      ))}
                    </View>
                  </View>

                  {/* Interleaved Round-by-Round Cards */}
                  {Array.from({ length: maxRounds }).map((_, roundIdx) => {
                    const roundNumber = roundIdx + 1;
                    const roundEntries = preparedGroup.filter((g: any) =>
                      Boolean(g.sortedSets[roundIdx])
                    );
                    if (roundEntries.length === 0) return null;

                    return (
                      <View
                        key={`hist_round_${sId}_${roundNumber}`}
                        className="bg-slate-900/90 p-3.5 rounded-2xl border border-slate-800 mb-2.5"
                      >
                        <View className="flex-row items-center mb-2.5 pb-1.5 border-b border-slate-800/80">
                          <View className="w-5 h-5 rounded-full bg-indigo-600/30 items-center justify-center mr-2">
                            <Text className="text-indigo-300 font-black text-[10px]">
                              {roundNumber}
                            </Text>
                          </View>
                          <Text className="text-white font-extrabold text-xs tracking-wide">
                            ROUND {roundNumber}
                          </Text>
                        </View>

                        <View className="rounded-xl border border-slate-800 overflow-hidden bg-slate-800/40">
                          {roundEntries.map((entry: any, entryIdx: number) => {
                            const { groupEx, slotTag, sortedSets } = entry;
                            const st = sortedSets[roundIdx];
                            const isWarmup = (st.set_type || 'normal') === 'warmup';

                            return (
                              <View key={st.id || `${slotTag}_set_${st.set_number}`}>
                                {entryIdx > 0 && (
                                  <View className="border-t border-indigo-500/20 bg-indigo-950/30 px-3 py-1 flex-row items-center justify-center">
                                    <ArrowDown color="#818cf8" size={10} className="mr-1" />
                                    <Text className="text-indigo-300 text-[9px] font-bold uppercase tracking-wider">
                                      Paired • {slotTag}
                                    </Text>
                                  </View>
                                )}
                                <View
                                  className={`px-3 py-2.5 ${
                                    isWarmup ? 'bg-amber-950/20' : ''
                                  }`}
                                >
                                  <View className="flex-row justify-between items-center">
                                    <View className="flex-row items-center flex-1 mr-2 min-w-0">
                                      <View className="bg-indigo-500/30 border border-indigo-500/50 px-1.5 py-0.5 rounded mr-2 shrink-0">
                                        <Text className="text-indigo-300 font-mono font-bold text-[10px]">
                                          {slotTag}
                                        </Text>
                                      </View>
                                      <View className="flex-1 min-w-0">
                                        <Text
                                          className="text-white font-bold text-xs"
                                          numberOfLines={1}
                                        >
                                          {groupEx.exercises?.name || 'Exercise'}
                                        </Text>
                                        <View className="flex-row items-center flex-wrap gap-1.5 mt-1">
                                          <Text className="text-slate-400 font-bold text-[10px]">
                                            Set {st.set_number}
                                          </Text>
                                          {renderSetBadges(
                                            st,
                                            groupEx.exercises?.is_bodyweight_only
                                          )}
                                        </View>
                                      </View>
                                    </View>
                                    <Text className="text-white font-black text-sm shrink-0">
                                      {groupEx.exercises?.is_bodyweight_only
                                        ? 'Bodyweight'
                                        : `${st.weight} lbs${groupEx.exercises?.is_unilateral ? ' ea' : ''}`}{' '}
                                      × {st.reps} reps
                                    </Text>
                                  </View>
                                </View>
                              </View>
                            );
                          })}
                        </View>
                      </View>
                    );
                  })}
                </View>
              );
            }
          }

          return elements;
        })()}
      </ScrollView>
    </View>
  );
}
