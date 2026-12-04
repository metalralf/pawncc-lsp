#include "good/helper.inc"

public OnGameModeInit()
{
	new total = Add(2, 3);
	return TotallyUndefinedFunction(total);
}
