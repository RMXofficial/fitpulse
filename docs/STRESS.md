# Stress in FitPulse

FitPulse shows a stress estimate from 0 to 100, where higher means more stressed. It is not a medical measurement.

## Why not use HRV, as Garmin and Fitbit do?

Garmin (via Firstbeat) and Fitbit calculate stress from beat-to-beat heart-rate variability (HRV) measured all day. The Fitbit Air gives Google HRV **only while you sleep**: one sample every 5 minutes, from about 01:00 to 09:00. Google does give **heart rate and steps for every minute of the day**, so daytime stress has to be calculated from those.

## 1. Stress minute by minute (daytime)

The idea is **"additional" or non-metabolic heart rate**. If your heart beats faster than usual while you are **not moving**, physical work doesn't explain the extra beats. Studies of everyday life link them to mental and emotional strain (Myrtek 2004; Verkuil et al. 2016).

Each minute is put into one of three groups:

| Group | Rule |
|---|---|
| **asleep** | inside a sleep session |
| **moving** | the minute has steps, then a short tail: 1 extra minute after < 20 steps, 4 after 20–59 steps, 10 after ≥ 60 steps (brisk walking keeps HR up for a while). Also: during a workout or a Google-detected exercise and 15 min after it; any minute where HR is above 40 % of your heart-rate reserve (effort without steps, such as cycling or lifting); and 5 min after such effort. |
| **still** | everything else. Only these minutes get a stress value. |

For a still minute:

```
e      = HR − resting HR                       (resting HR = today's value from Google, else your 30-day average)
e5     = average of e over the still minutes in the last 5 minutes   (smooths out one-minute blips)
z      = (e5 − your normal) ÷ your spread
stress = 25 + 25 × z, kept between 0 and 100
```

**Your normal and spread are personal.** For each of the previous 14 days, FitPulse takes the median of e5 over the day's still minutes. "Your normal" is the median of those daily medians. "Your spread" is the median of the daily median absolute deviations × 1.4826, which makes it comparable to a standard deviation, with a floor of 3 bpm. A day needs at least 60 still minutes to count. Brown et al. (2020) found that using each person's own whole-day data works better than a lab calibration. Until there are 3 such days, FitPulse uses starting values: a normal of 8 bpm (sitting is usually 5–10 bpm above lying-down resting HR) and a spread of 6 bpm.

So **a minute at your usual sitting heart rate scores 25.** One spread above that scores 50, two spreads 75, and three or more 100.

The levels use the same bands as Garmin/Firstbeat, so the numbers feel familiar:

| 0–25 | 26–50 | 51–75 | 76–100 |
|---|---|---|---|
| Rest | Low | Medium | High |

## 2. Daily stress score

The daily score is a weighted average of whichever of these parts exist for the day. Missing parts are left out, and the weights are scaled back up to 100 %.

| Part | Weight | Value (0–100, higher = more stress) |
|---|---|---|
| Daytime | 40 % | average stress of the day's still minutes (needs ≥ 30) |
| Night body signals | 30 % | `50 + 16.7 × mean(z)`, using −z of night HRV and +z of resting HR vs your 30-day baseline (each z capped at ±3). Lower HRV and higher resting HR mean more stress (Kim et al. 2018). |
| Sleep | 15 % | 100 − sleep score |
| Your check-ins | 15 % | (average stress answer − 1) × 25 |

## 3. Live (Live tab)

The Live tab applies the same formula to the newest heart-rate reading. It is only valid while you are sitting still, and the tile says so. When the band is connected over Bluetooth and sends beat-to-beat (RR) intervals, the tile also shows the RMSSD of the last minute. Intervals outside 300–2000 ms, or changing by more than 20 % from one beat to the next, are dropped as artefacts.

## 4. Coach

If today's daytime average goes above 50, or there are 20 or more high-stress minutes in a row, the Plan adds **5 minutes of slow breathing**: in for 4 s, out for 6 s, which is 6 breaths a minute. Slow breathing at about 6 per minute raises HRV and lowers stress and anxiety (Lehrer & Gevirtz 2014; Zaccaro et al. 2018).

## Limits

- **Excitement and stress look the same.** Caffeine, a hot room, illness, alcohol, and standing up all raise heart rate too.
- **Steps don't catch every movement.** Pushing a stroller or carrying things may show as stress.
- **Steps are needed.** If a day has no per-minute steps yet (for example, before the first sync), walking can't be separated from stress, and the card warns you.
- **HRV during sleep only.** Daytime HRV would be better, but Google doesn't provide it for the Fitbit Air.

## Sources

- Myrtek M. *Heart and Emotion: Ambulatory Monitoring Studies in Everyday Life.* Hogrefe & Huber, 2004.
- Verkuil B, Brosschot JF, Tollenaar MS, Lane RD, Thayer JF. Prolonged non-metabolic heart rate variability reduction as a physiological marker of psychological stress in daily life. *Ann Behav Med* 2016;50(5):704–714.
- Brown SBRE, Brosschot JF, Versluis A, Thayer JF, Verkuil B. New methods to optimally detect episodes of non-metabolic heart rate variability reduction as an indicator of psychological stress in everyday life. *Front Neurosci* 2020 (doi 10.3389/fnins.2020.564123).
- Kim HG, Cheon EJ, Bai DS, Lee YH, Koo BH. Stress and heart rate variability: a meta-analysis and review of the literature. *Psychiatry Investig* 2018;15(3):235–245.
- Lehrer PM, Gevirtz R. Heart rate variability biofeedback: how and why does it work? *Front Psychol* 2014;5:756.
- Zaccaro A et al. How breath-control can change your life: a systematic review on psycho-physiological correlates of slow breathing. *Front Hum Neurosci* 2018;12:353.
- Firstbeat Technologies. *Stress and Recovery Analysis Method Based on 24-hour Heart Rate Variability* (white paper): the source of the 0–25 / 26–50 / 51–75 / 76–100 bands.
