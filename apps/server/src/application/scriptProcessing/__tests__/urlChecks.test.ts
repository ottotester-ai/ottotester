/**
 * Reading a pattern: the ways it can read, with its groups opened, and
 * whether an alternative spans it. What each reader does with them is tested
 * beside that reader.
 */
import { describe, expect, it } from 'vitest'
import { patternTokens, spansAlternatives, waysToRead } from '../urlChecks.js'

/** Each way as text, `·` for a part whose text isn't fixed. */
const ways = (pattern: string) => waysToRead(patternTokens(pattern)).map(row => row.map(t => (t.kind === 'gap' ? '·' : t.ch)).join(''))

describe('waysToRead', () => {
  it.each([
    ['no group', String.raw`https:\/\/a\.b\/c`, ['https://a.b/c']],
    ['a group, whatever it is called', '(a)(?:b)(?<host>c)(?i:d)e', ['abcde']],
    ['a group in a group', '(a(b|c)d)e', ['abde', 'acde']],
    ['each alternative of a group', 'a(b|cd|)e', ['abe', 'acde', 'ae']],
    ['an alternative that spans it', 'a|b(c|d)', ['a', 'bc', 'bd']],
    ['a character that may be left out', 'https?:', ['https:', 'http:']],
    ['a group that may be left out', '(www[.])?a', ['www.a', 'a']],
    ['one that may be left out, lazily', 'a(b)??c', ['abc', 'ac']],
    ['one that may come again, which ends the text', 'a(b)*c', ['ab·c', 'ac']],
    ['one that may come again, lazily', 'ab*?c', ['ab·c', 'ac']],
    ['any text, which stays a gap', 'a.*c', ['a··c']],
    ['a set that may be left out, which stays a gap', 'a[bc]?d', ['a··d']],
    ['a look-ahead, apart', 'a(?=b)c', ['a·b·c']],
    ['a look-ahead for what is not there, each alternative apart', 'a(?!b|c)d', ['a·b·d', 'a·c·d']],
    ['a look-behind, apart', '(?<=a)b(?<!c)d', ['·a·b·c·d']],
    ['a bracket that closes nothing', 'a)b', ['a·b']],
    ['a group that is not closed', 'a(b', ['ab']],
    ['a bracket that is text', String.raw`a\(b\)\?c`, ['a(b)?c']],
  ])('reads %s', (_what, pattern, expected) => {
    expect(ways(pattern)).toEqual(expected)
  })

  it.each([
    ['one character', '[.]', '.'],
    ['one escaped character', String.raw`[\/]`, '/'],
    ['any character', '[^]', '·'],
    ['any but one', '[^.]', '·'],
    ['a kind of character', String.raw`[\w]`, '·'],
    ['two characters', '[ab]', '·'],
    ['none', '[]', '·'],
  ])('reads a set of %s', (_what, pattern, expected) => {
    expect(ways(`${pattern}x`)).toEqual([`${expected}x`])
  })

  it('reads what is past the most ways in the pieces it was given in', () => {
    const many = ways(`${'(a|b)'.repeat(7)}c`)
    expect(many).toHaveLength(64)
    expect(many[0]).toBe('aaaaaa·a·b·c')
    expect(many[63]).toBe('bbbbbb·a·b·c')
    expect(ways(`${'(a|b)'.repeat(6)}c?d`)[0]).toBe('aaaaaac·d')
  })
})

describe('spansAlternatives', () => {
  it.each([
    ['a|b', true], ['(a)|b', true], ['(?!a)|b', true], ['(a|b)c', false], ['(?:a|b)', false], ['(?!a|b)c', false], ['(?<=a|b)c', false],
    [String.raw`a\|b`, false], ['a[|]b', false], ['ab', false],
  ])('%s: %s', (pattern, expected) => {
    expect(spansAlternatives(patternTokens(pattern))).toBe(expected)
  })
})
